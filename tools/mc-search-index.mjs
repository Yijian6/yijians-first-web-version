// Minecraft 全文搜索的索引抽取。build-mc.mjs 调用，tools/tests/ 直接测试。
// 规则见 AGENTS.md「Minecraft 全文搜索」。
//
// 输出 mc/search-index.json：
//   { v: 1, docs: [{ t: 标题, u: '/mc/<领域>/<篇>', d: 日期, g: 领域名, s: [[锚点, 小节标题, 正文], ...] }] }
// 文字统一做 NFKC：全角字母数字、全角空格变成半角，搜「AI」能命中「ＡＩ」。
// 浏览器端只需再做一次 toLowerCase，长度不变，摘录的位置就能直接对回原文。

const FENCE_RE = /^\s*(```|~~~)/;
// 和 build-mc.mjs 的 headingAnchors / 渲染器同一口径：只有 h1–h3 编号成 sN
// 空标题（一行只有「##」）渲染器照样编号，这里也必须算上，否则后面的锚点全部错位
const HEADING_RE = /^(#{1,3})(?:[ 	]+(.*?))?(?:[ 	]+#+)?[ 	]*$/;

function norm(s) {
  return s.normalize('NFKC').replace(/\s+/g, ' ').trim();
}

/* 一行 markdown → 纯文字。只做「去标记」，不做任何语义改写。 */
export function cleanLine(line) {
  return line
    .replace(/<[^>]+>/g, ' ')                                   // 内嵌 HTML
    .replace(/!\[\[[^\]]*\]\]/g, ' ')                           // Obsidian 图片 ![[x.png]]
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')                      // 图片 ![alt](src)
    .replace(/\[\[([^\]]+)\]\]/g, (_, inner) => {               // 内链 [[文章#小节|显示文字]]
      const bar = inner.indexOf('|');
      return bar >= 0 ? inner.slice(bar + 1) : inner.split('#')[0];
    })
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')                    // 链接 [文字](网址)
    .replace(/^\s*>\s?/, '')                                    // 引用
    .replace(/\[![\w-]+\][+-]?/g, ' ')                          // Obsidian callout 标记
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, '')   // 列表、任务清单
    .replace(/^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/, ' ') // 表格分隔行
    .replace(/\|/g, ' ')                                        // 表格竖线
    .replace(/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/, ' ')             // 分割线
    .replace(/\*\*|__|~~|==|`|\$/g, ' ');                       // 加粗、删除线、高亮、行内代码、公式定界
  // 单星号斜体不处理：和 C 指针 *p 分不开，留着星号也不影响搜索
}

/* 正文 → 小节列表 [{ anchor, heading, text }] 和标题个数。
   围栏代码块原样保留（代码也要能搜到），mermaid 图的源码不收：那是绘图语法，不是给人读的字。 */
export function markdownToSections(body) {
  const sections = [{ anchor: '', heading: '', lines: [] }];
  let fence = null;
  let fenceLang = '';
  let headingCount = 0;

  for (const raw of body.split(/\r?\n/)) {
    const fenceMatch = raw.match(FENCE_RE);
    if (fence) {
      if (fenceMatch && fenceMatch[1] === fence) {
        fence = null;
      } else if (fenceLang !== 'mermaid') {
        sections[sections.length - 1].lines.push(raw);
      }
      continue;
    }
    if (fenceMatch) {
      fence = fenceMatch[1];
      fenceLang = raw.trim().slice(3).trim().toLowerCase();
      continue;
    }
    const heading = raw.match(HEADING_RE);
    if (heading) {
      headingCount += 1;
      sections.push({ anchor: `s${headingCount}`, heading: norm(cleanLine(heading[2] || '')), lines: [] });
      continue;
    }
    sections[sections.length - 1].lines.push(cleanLine(raw));
  }

  return {
    headingCount,
    sections: sections
      .map((s) => ({ anchor: s.anchor, heading: s.heading, text: norm(s.lines.join(' ')) }))
      .filter((s) => s.heading || s.text),
  };
}

/* 渲染好的页面里实际有几个带 sN 锚点的小标题 */
export function renderedHeadingCount(html) {
  return (html.match(/<h[1-3] id="s\d+"/g) || []).length;
}

/* 一篇文章 → 索引条目。锚点对不上渲染结果时（比如引用块里的标题，正则扫不到但渲染器会编号），
   宁可不给锚点、只跳到文章开头，也不能跳错地方。 */
export function searchDoc({ title, url, date, domainName, body, html }) {
  const { headingCount, sections } = markdownToSections(body);
  const anchorsOk = headingCount === renderedHeadingCount(html);
  return {
    doc: {
      t: norm(title),
      u: url,
      d: date || '',
      g: domainName,
      s: sections.map((s) => [anchorsOk ? s.anchor : '', s.heading, s.text]),
    },
    anchorsOk,
  };
}

export function searchIndexJson(docs) {
  return `${JSON.stringify({ v: 1, docs })}\n`;
}
