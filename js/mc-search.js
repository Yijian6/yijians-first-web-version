// mc-search.js — Minecraft 全文搜索。规则见 AGENTS.md「Minecraft 全文搜索」。
// 必须是 ES5：tools/mobile-compat-check.mjs 会遍历 js/ 检查。
//
// 前半是纯函数（window.MCSearch），tools/tests/ 在 node 里直接测；后半才碰 DOM。
// 索引 /mc/search-index.json 由 npm run build:mc 生成，文字已经做过 NFKC，
// 这里只需要 toLowerCase —— 长度不变，命中位置能直接对回原文取摘录。

(function (window) {
  var MAX_RESULTS = 30;
  var SNIPPET_BEFORE = 24;
  var SNIPPET_AFTER = 48;

  function normalize(s) {
    s = String(s === undefined || s === null ? '' : s);
    if (s.normalize) {
      try { s = s.normalize('NFKC'); } catch (err) { /* 老浏览器没有 normalize，原样用 */ }
    }
    return s.toLowerCase();
  }

  /* 空格分隔的多个词，全部命中才算；去重、去空 */
  function termsOf(query) {
    var parts = normalize(query).split(/\s+/);
    var out = [];
    for (var i = 0; i < parts.length; i += 1) {
      if (parts[i] && out.indexOf(parts[i]) < 0) out.push(parts[i]);
    }
    return out;
  }

  function countOf(hay, needle) {
    var n = 0;
    var at = hay.indexOf(needle);
    while (at >= 0) {
      n += 1;
      at = hay.indexOf(needle, at + needle.length);
    }
    return n;
  }

  /* 小写副本只算一次：每敲一个字都要全量扫，别每次都重新 toLowerCase 二十几万字 */
  function prepare(index) {
    var docs = (index && index.docs) || [];
    return docs.map(function (d) {
      return {
        raw: d,
        title: d.t.toLowerCase(),
        sections: d.s.map(function (s) { return [s[1].toLowerCase(), s[2].toLowerCase()]; })
      };
    });
  }

  function search(prepared, query) {
    var terms = termsOf(query);
    var results = [];
    if (!terms.length) return { terms: terms, total: 0, results: results };

    for (var i = 0; i < prepared.length; i += 1) {
      var doc = prepared[i];
      var found = {};
      var score = 0;
      var hits = 0;
      var best = -1;
      var bestScore = 0;
      var t;
      for (t = 0; t < terms.length; t += 1) {
        if (doc.title.indexOf(terms[t]) >= 0) {
          found[terms[t]] = true;
          score += 100;
        }
      }
      for (var s = 0; s < doc.sections.length; s += 1) {
        var secScore = 0;
        for (t = 0; t < terms.length; t += 1) {
          var inHeading = countOf(doc.sections[s][0], terms[t]);
          var inText = countOf(doc.sections[s][1], terms[t]);
          if (inHeading || inText) found[terms[t]] = true;
          if (inHeading) score += 20;
          hits += inHeading + inText;
          secScore += inHeading * 20 + inText;
        }
        if (secScore > bestScore) {
          bestScore = secScore;
          best = s;
        }
      }
      var all = true;
      for (t = 0; t < terms.length; t += 1) {
        if (!found[terms[t]]) { all = false; break; }
      }
      if (!all) continue;
      score += Math.min(hits, 20);
      results.push({ doc: doc.raw, prepared: doc, score: score, hits: hits, section: best });
    }

    // 分数相同按日期新的在前；附页可能没有日期，排在同分的最后
    results.sort(function (a, b) {
      if (b.score !== a.score) return b.score - a.score;
      if (a.doc.d !== b.doc.d) return a.doc.d < b.doc.d ? 1 : -1;
      return a.doc.t < b.doc.t ? -1 : 1;
    });
    return { terms: terms, total: results.length, results: results.slice(0, MAX_RESULTS) };
  }

  /* 把 [from, to) 这段原文切成「普通 / 命中」片段，供 textContent 逐段渲染（不拼 HTML） */
  function markSegments(raw, lower, terms, from, to) {
    var segs = [];
    var pos = from;
    while (pos < to) {
      var next = -1;
      var len = 0;
      for (var t = 0; t < terms.length; t += 1) {
        var at = lower.indexOf(terms[t], pos);
        if (at >= 0 && at < to && (next < 0 || at < next || (at === next && terms[t].length > len))) {
          next = at;
          len = terms[t].length;
        }
      }
      if (next < 0) {
        segs.push([raw.slice(pos, to), false]);
        break;
      }
      if (next > pos) segs.push([raw.slice(pos, next), false]);
      var end = Math.min(next + len, to);
      segs.push([raw.slice(next, end), true]);
      pos = end;
    }
    return segs;
  }

  /* 命中处前后的一小段原文。toLowerCase 改变了长度的极少数字符（如 İ）对不上位置时，
     退回到从段首截取，宁可不高亮也不能高亮错字。 */
  function snippet(raw, lower, terms) {
    if (!raw) return [];
    if (raw.length !== lower.length) return [[raw.slice(0, SNIPPET_BEFORE + SNIPPET_AFTER), false]];
    var first = -1;
    for (var t = 0; t < terms.length; t += 1) {
      var at = lower.indexOf(terms[t]);
      if (at >= 0 && (first < 0 || at < first)) first = at;
    }
    var from = first < 0 ? 0 : Math.max(0, first - SNIPPET_BEFORE);
    var to = Math.min(raw.length, (first < 0 ? 0 : first) + SNIPPET_AFTER + (first < 0 ? SNIPPET_BEFORE : 0));
    var segs = markSegments(raw, lower, terms, from, to);
    if (from > 0) segs.unshift(['…', false]);
    if (to < raw.length) segs.push(['…', false]);
    return segs;
  }

  function hrefFor(result, query) {
    var sec = result.section >= 0 ? result.doc.s[result.section] : null;
    var anchor = sec && sec[0] ? '#' + sec[0] : '';
    return result.doc.u + '?q=' + encodeURIComponent(String(query).replace(/^\s+|\s+$/g, '')) + anchor;
  }

  window.MCSearch = {
    MAX_RESULTS: MAX_RESULTS,
    normalize: normalize,
    termsOf: termsOf,
    prepare: prepare,
    search: search,
    markSegments: markSegments,
    snippet: snippet,
    hrefFor: hrefFor
  };
})(this);

// ---------- 页面部分 ----------

(function (window, document) {
  if (!document || !document.querySelector || !window.MCSearch) return;

  var core = window.MCSearch;
  var compat = window.JueCompat;
  var INDEX_URL = '/mc/search-index.json';
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var ZERO_REPORT_MS = 1500;
  var ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">'
    + '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5" stroke-linecap="round"/></svg>';

  function param(name) {
    var m = new RegExp('[?&]' + name + '=([^&#]*)').exec(window.location.search);
    if (!m) return '';
    try { return decodeURIComponent(m[1].replace(/\+/g, ' ')); } catch (err) { return ''; }
  }

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function appendSegments(parent, segs) {
    for (var i = 0; i < segs.length; i += 1) {
      parent.appendChild(segs[i][1] ? el('mark', 'mcs-mark', segs[i][0]) : document.createTextNode(segs[i][0]));
    }
  }

  // ---------- 索引加载 ----------

  var prepared = null;
  var loading = null;

  function loadIndex() {
    if (prepared) return { then: function (fn) { fn(prepared); return this; } };
    if (loading) return loading;
    var get = compat && compat.fetchWithTimeout
      ? compat.fetchWithTimeout(INDEX_URL, {}, 15000)
      : window.fetch(INDEX_URL);
    loading = get.then(function (res) {
      if (!res.ok) throw new Error('index ' + res.status);
      return res.json();
    }).then(function (index) {
      prepared = core.prepare(index);
      return prepared;
    });
    loading['catch'](function () { loading = null; });   // 失败了下次再试
    return loading;
  }

  // ---------- 浮层 ----------

  var overlay = null;
  var input = null;
  var statusEl = null;
  var list = null;
  var opened = false;
  var pushedState = false;
  var previousFocus = null;
  var renderTimer = null;
  var zeroTimer = null;
  var pendingZero = '';
  var reported = {};
  var isWorldPage = Boolean(document.querySelector('.mc-sign-group'));

  function build() {
    if (overlay) return;
    overlay = el('div', 'mcs');
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', '搜索全部文章');
    overlay.hidden = true;

    var panel = el('div', 'mcs-panel');
    var form = el('form', 'mcs-bar');
    form.setAttribute('role', 'search');
    var icon = el('span', 'mcs-bar-icon');
    icon.innerHTML = ICON;   // 固定的图标字符串，不含任何外部输入
    input = el('input', 'mcs-input');
    input.type = 'search';
    input.placeholder = '搜索全部文章';
    input.setAttribute('aria-label', '搜索关键词');
    input.setAttribute('autocomplete', 'off');
    input.setAttribute('autocapitalize', 'off');
    input.setAttribute('spellcheck', 'false');
    input.setAttribute('enterkeyhint', 'search');
    var cancel = el('button', 'mcs-cancel', '取消');
    cancel.type = 'button';
    form.appendChild(icon);
    form.appendChild(input);
    form.appendChild(cancel);

    statusEl = el('p', 'mcs-status');
    statusEl.setAttribute('aria-live', 'polite');
    list = el('ol', 'mcs-results');

    panel.appendChild(form);
    panel.appendChild(statusEl);
    panel.appendChild(list);
    overlay.appendChild(panel);
    document.body.appendChild(overlay);

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var first = list.querySelector('a');
      if (first) window.location.href = first.href;
    });
    cancel.addEventListener('click', function () { close(false); });
    // 点浮层空白处关闭（桌面端面板外的区域）
    overlay.addEventListener('click', function (e) {
      if (e.target === overlay) close(false);
    });
    // 中文输入法组字过程中不搜：拼音字母会让结果乱跳
    input.addEventListener('input', function (e) {
      if (e.isComposing) return;
      schedule();
    });
    input.addEventListener('compositionend', schedule);
    input.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowDown') {
        var first = list.querySelector('a');
        if (first) { e.preventDefault(); first.focus(); }
      }
    });
    list.addEventListener('keydown', function (e) {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      var links = Array.prototype.slice.call(list.querySelectorAll('a'));
      var at = links.indexOf(document.activeElement);
      if (at < 0) return;
      e.preventDefault();
      if (e.key === 'ArrowDown' && at < links.length - 1) links[at + 1].focus();
      else if (e.key === 'ArrowUp') (at > 0 ? links[at - 1] : input).focus();
    });
    overlay.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        e.preventDefault();
        close(false);
      } else if (e.key === 'Tab') {
        trapTab(e);
      }
    });
  }

  function trapTab(e) {
    var focusable = Array.prototype.slice.call(overlay.querySelectorAll('input, button, a[href]'));
    if (!focusable.length) return;
    var first = focusable[0];
    var last = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }

  function schedule() {
    window.clearTimeout(renderTimer);
    renderTimer = window.setTimeout(render, 60);
  }

  /* 没搜到的词记进数据统计 —— 读者想找、但还没写的东西，就是选题清单。
     打字中途的半截词不算：停顿 1.5 秒还是 0 结果，或者带着 0 结果关掉，才记。 */
  function reportZero() {
    window.clearTimeout(zeroTimer);
    var q = pendingZero;
    pendingZero = '';
    if (!q || reported[q] || !window.JueTrack) return;
    reported[q] = true;
    window.JueTrack.event('search', { target: q, value: 0 });
  }

  function render() {
    var query = input.value;
    var trimmed = query.replace(/^\s+|\s+$/g, '');
    window.clearTimeout(zeroTimer);
    pendingZero = '';

    if (isWorldPage && window.history.replaceState) {
      try {
        window.history.replaceState(window.history.state, '',
          window.location.pathname + (trimmed ? '?q=' + encodeURIComponent(trimmed) : ''));
      } catch (err) { /* 微信等环境可能不让改，搜索本身不受影响 */ }
    }

    list.textContent = '';
    if (!trimmed) {
      statusEl.textContent = '';
      return;
    }
    if (!prepared) {
      statusEl.textContent = '正在载入……';
      loadIndex().then(function () { if (opened) render(); }, function () {
        statusEl.textContent = '索引没加载出来，检查一下网络再试';
      });
      return;
    }

    var r = core.search(prepared, query);
    if (!r.total) {
      statusEl.textContent = '没有找到「' + trimmed + '」';
      pendingZero = trimmed.slice(0, 40);
      zeroTimer = window.setTimeout(reportZero, ZERO_REPORT_MS);
      return;
    }
    statusEl.textContent = r.total > r.results.length
      ? '找到 ' + r.total + ' 篇，显示前 ' + r.results.length + ' 篇'
      : '找到 ' + r.total + ' 篇';

    for (var i = 0; i < r.results.length; i += 1) {
      var res = r.results[i];
      var doc = res.doc;
      var li = el('li', 'mcs-item');
      var a = el('a', 'mcs-result');
      a.href = core.hrefFor(res, query);

      var title = el('span', 'mcs-result-title');
      appendSegments(title, core.markSegments(doc.t, res.prepared.title, r.terms, 0, doc.t.length));
      a.appendChild(title);

      var meta = [doc.g];
      if (doc.d) meta.push(doc.d);
      if (res.hits) meta.push(res.hits + ' 处');
      var sec = res.section >= 0 ? doc.s[res.section] : null;
      if (sec && sec[1]) meta.push('§ ' + sec[1]);
      a.appendChild(el('span', 'mcs-result-meta', meta.join(' · ')));

      if (sec && sec[2]) {
        var snip = el('span', 'mcs-result-snippet');
        appendSegments(snip, core.snippet(sec[2], res.prepared.sections[res.section][1], r.terms));
        a.appendChild(snip);
      }
      li.appendChild(a);
      list.appendChild(li);
    }
  }

  function open(initial) {
    build();
    if (opened) {
      input.focus();
      return;
    }
    opened = true;
    previousFocus = document.activeElement;
    overlay.hidden = false;
    if (compat) {
      compat.installVisualViewport();
      compat.lockBodyScroll();
    }
    // 手机上按返回键应该是关掉搜索，而不是离开这一页
    try {
      window.history.pushState({ mcSearch: true }, '', window.location.href);
      pushedState = true;
    } catch (err) {
      pushedState = false;
    }
    if (typeof initial === 'string' && initial) input.value = initial;
    // iOS 只在用户手势的同一调用栈里弹键盘，所以同步 focus
    input.focus();
    loadIndex();
    render();
  }

  function close(fromPopstate) {
    if (!opened) return;
    if (pendingZero) reportZero();
    opened = false;
    overlay.hidden = true;
    if (compat) compat.unlockBodyScroll();
    if (pushedState && !fromPopstate) {
      pushedState = false;
      window.history.back();
    }
    pushedState = false;
    if (previousFocus && previousFocus.focus) previousFocus.focus();
  }

  window.addEventListener('popstate', function () {
    if (opened) close(true);
  });

  function editing(target) {
    var tag = target && target.nodeName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (target && target.isContentEditable);
  }

  document.addEventListener('keydown', function (e) {
    if (opened || e.defaultPrevented) return;
    var isSlash = e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey;
    var isCmdK = (e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'K');
    if ((isSlash && !editing(e.target)) || isCmdK) {
      e.preventDefault();
      open(param('q'));
    }
  });

  // ---------- 入口按钮（由 JS 生成：没有 JS 就没有按钮，不会留一个点了没反应的东西） ----------

  function entryButton(cls, label, withKey) {
    var btn = el('button', 'mcs-entry ' + cls);
    btn.type = 'button';
    btn.innerHTML = ICON;   // 固定的图标字符串
    btn.appendChild(el('span', 'mcs-entry-label', label));
    if (withKey) btn.appendChild(el('kbd', 'mcs-entry-key', '/'));
    btn.addEventListener('click', function () { open(param('q')); });
    // 手指放上去就开始下载索引，点开时多半已经到了
    btn.addEventListener('pointerenter', loadIndex);
    btn.addEventListener('touchstart', loadIndex, { passive: true });
    btn.addEventListener('focus', loadIndex);
    return btn;
  }

  var sign = document.querySelector('.mc-sign-group');
  var topbar = document.querySelector('.mca-topbar');
  var back = document.querySelector('.mcd-back');
  if (sign) {
    sign.parentNode.insertBefore(entryButton('mcs-entry--world', '搜索全部文章', true), sign.nextSibling);
  } else if (topbar) {
    var exportBtn = document.getElementById('mcaExport');
    topbar.insertBefore(entryButton('mcs-entry--bar', '搜索', false), exportBtn);
  } else if (back) {
    var row = el('div', 'mcs-toprow');
    back.parentNode.insertBefore(row, back);
    row.appendChild(back);
    row.appendChild(entryButton('mcs-entry--bar', '搜索', false));
  }

  // 地图页带着 ?q= 打开：直接展示这次搜索（可以把搜索结果链接发给别人）
  if (isWorldPage && param('q')) open(param('q'));

  // ---------- 文章页：按 ?q= 高亮正文里的命中，并滚到第一处 ----------

  function skipNode(node, root) {
    for (var p = node.parentNode; p && p !== root; p = p.parentNode) {
      if (p.nodeName === 'SCRIPT' || p.nodeName === 'STYLE' || p.nodeName === 'MARK' || p.namespaceURI === SVG_NS) return true;
      // 公式拆成了几十层 span，包 mark 会把排版打碎；mermaid 图是 SVG
      if (p.classList && (p.classList.contains('katex') || p.classList.contains('mc-mermaid'))) return true;
    }
    return false;
  }

  function highlightArticle() {
    var body = document.querySelector('.mca-body');
    var query = param('q');
    if (!body || !query) return;
    var terms = core.termsOf(query);
    if (!terms.length) return;

    var nodes = [];
    var walker = document.createTreeWalker(body, 4 /* NodeFilter.SHOW_TEXT */, null, false);
    for (var n = walker.nextNode(); n; n = walker.nextNode()) {
      if (n.nodeValue && !skipNode(n, body)) nodes.push(n);
    }

    var marks = [];
    for (var i = 0; i < nodes.length && marks.length < 300; i += 1) {
      var text = nodes[i].nodeValue;
      var lower = text.toLowerCase();
      if (lower.length !== text.length) continue;
      var segs = core.markSegments(text, lower, terms, 0, text.length);
      if (segs.length === 1 && !segs[0][1]) continue;
      var frag = document.createDocumentFragment();
      for (var s = 0; s < segs.length; s += 1) {
        if (segs[s][1]) {
          var mark = el('mark', 'mcs-hit', segs[s][0]);
          marks.push(mark);
          frag.appendChild(mark);
        } else {
          frag.appendChild(document.createTextNode(segs[s][0]));
        }
      }
      nodes[i].parentNode.replaceChild(frag, nodes[i]);
    }
    if (!marks.length) return;

    // 有 #sN 就从那一节开始找第一处命中；浏览器已经滚到那一节，这里再对准到词本身
    var target = marks[0];
    var anchor = window.location.hash ? document.getElementById(window.location.hash.slice(1)) : null;
    if (anchor && anchor.compareDocumentPosition) {
      for (var m = 0; m < marks.length; m += 1) {
        if (anchor.compareDocumentPosition(marks[m]) & 4 /* FOLLOWING */) { target = marks[m]; break; }
      }
    }
    target.className += ' mcs-hit--current';
    window.requestAnimationFrame(function () {
      try {
        target.scrollIntoView({ block: 'center' });
      } catch (err) {
        target.scrollIntoView(true);
      }
    });
  }

  highlightArticle();
})(window, document);
