"""Local multi-engine mobile compatibility smoke test.

Requires: pip install playwright
          playwright install chromium firefox webkit
"""

import argparse
import http.server
import json
import os
import re
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright


ROOT = Path(__file__).resolve().parents[1]
POLICY = json.loads((ROOT / "tools" / "site-policy.json").read_text(encoding="utf-8"))
PAGES = sorted(
    path.name
    for path in ROOT.glob("*.html")
    if path.name not in POLICY["excludedHtml"]
)
VIEWPORTS = [tuple(item) for item in POLICY["viewports"]]
KNOWN_WEBKIT_WARNING = 'Viewport argument key "interactive-widget" not recognized'
WECHAT_IOS_UA = (
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) "
    "AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 "
    "MicroMessenger/8.0.50 NetType/WIFI Language/zh_CN"
)


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def translate_path(self, path):
        """把干净网址映射回磁盘文件，模仿 Cloudflare Pages 的行为。

        站内链接写的是 /work、/mc/csapp/，磁盘上是 work.html、
        mc/csapp/index.html。不做这层映射，本地起服务点链接全是 404，
        而线上是好的 —— 那种「本地坏线上好」最容易让人误判。
        只在原路径不存在时才回退，不会遮住真正缺失的文件。
        """
        full = super().translate_path(path)
        if os.path.isdir(full):
            return full
        if not os.path.exists(full) and not os.path.splitext(full)[1]:
            candidate = full + ".html"
            if os.path.isfile(candidate):
                return candidate
        return full


class QuietServer(http.server.ThreadingHTTPServer):
    def handle_error(self, _request, _client_address):
        pass


def scroll_full_page(page):
    page.evaluate(
        """async () => {
          const step = Math.max(240, Math.floor(window.innerHeight * 0.65));
          for (let y = 0; y < document.documentElement.scrollHeight; y += step) {
            window.scrollTo(0, y);
            await new Promise(resolve => setTimeout(resolve, 40));
          }
        }"""
    )


SEARCH_VIEWPORTS = {(390, 844), (1366, 768)}


def search_probe_term():
    """从搜索索引里挑一个一定存在的词：第一篇文章正文里的两个连续汉字。
    不写死词：文章改了、删了，测试照样成立。"""
    index = json.loads((ROOT / "mc" / "search-index.json").read_text(encoding="utf-8"))
    for doc in index["docs"]:
        for _anchor, _heading, text in doc["s"]:
            match = re.search(r"[\u4e00-\u9fff]{2}", text)
            if match:
                return match.group(0)
    raise RuntimeError("search index has no CJK text to probe")


def check_search(page, term):
    """地图页：打开搜索 → 输入 → 出结果 → 点第一条 → 落到文章并高亮命中。"""
    issues = []
    page.click(".mcs-entry--world")
    page.wait_for_selector(".mcs:not([hidden]) .mcs-input", timeout=5_000)
    page.fill(".mcs-input", term)
    page.wait_for_selector(".mcs-result", timeout=8_000)
    if page.evaluate(
        "() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1"
    ):
        issues.append("search overlay causes horizontal overflow")
    href = page.get_attribute(".mcs-result", "href") or ""
    if "?q=" not in href:
        issues.append(f"search result link lacks ?q=: {href}")
    with page.expect_navigation(timeout=15_000):
        page.click(".mcs-result")
    page.wait_for_timeout(400)
    if page.evaluate("() => document.querySelectorAll('.mca-body mark.mcs-hit').length") == 0:
        issues.append(f"article opened from search has no highlighted hits for {term!r}")
    return issues


def inspect_images(page):
    return page.evaluate(
        """async () => {
          const images = [...document.images];
          const delay = milliseconds => new Promise(resolve => {
            setTimeout(resolve, milliseconds);
          });

          for (const image of images.filter(item => !item.complete)) {
            image.scrollIntoView({ block: 'center', inline: 'nearest' });
            await new Promise(resolve => requestAnimationFrame(
              () => requestAnimationFrame(resolve)
            ));
            if (!image.complete) {
              await Promise.race([
                new Promise(resolve => {
                  image.addEventListener('load', resolve, { once: true });
                  image.addEventListener('error', resolve, { once: true });
                }),
                delay(5000)
              ]);
            }
          }

          await Promise.all(images.map(async image => {
            try {
              if (image.decode) {
                await Promise.race([
                  image.decode(),
                  delay(5000)
                ]);
              }
            } catch (_) {}
          }));
          return images.map(image => {
            const rect = image.getBoundingClientRect();
            const fit = image.dataset.mediaFit;
            const naturalRatio = image.naturalWidth / image.naturalHeight;
            const renderedRatio = rect.width / rect.height;
            return {
              src: image.getAttribute('src'),
              complete: image.complete,
              naturalWidth: image.naturalWidth,
              naturalHeight: image.naturalHeight,
              fit,
              ratioError: fit === 'natural' && naturalRatio
                ? Math.abs(renderedRatio - naturalRatio) / naturalRatio
                : 0
            };
          });
        }"""
    )


def run(engine_names, quick):
    os.chdir(ROOT)
    server = QuietServer(("127.0.0.1", 0), QuietHandler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    origin = f"http://127.0.0.1:{server.server_port}"
    issues = []
    search_term = search_probe_term()
    viewports = [(390, 844), (1366, 768)] if quick else VIEWPORTS
    pages = (
        [page for page in PAGES if page in {
            "index.html",
            "work.html",
            "offer.html",
            "passion.html",
            "minecraft.html",
            "universe.html",
        }]
        if quick
        else PAGES
    )

    with sync_playwright() as playwright:
        launchers = {
            "chromium": playwright.chromium,
            "firefox": playwright.firefox,
            "webkit": playwright.webkit,
        }
        for engine_name in engine_names:
            browser = launchers[engine_name].launch(headless=True)
            ua_modes = [("browser", None)]
            if engine_name == "webkit":
                ua_modes.append(("wechat", WECHAT_IOS_UA))

            for mode_name, user_agent in ua_modes:
                for width, height in viewports:
                    options = {
                        "viewport": {"width": width, "height": height},
                        "has_touch": width <= 1024,
                    }
                    if engine_name != "firefox":
                        options["is_mobile"] = width <= 430
                    if user_agent:
                        options["user_agent"] = user_agent
                    context = browser.new_context(**options)

                    for page_name in pages:
                        page = context.new_page()
                        page_errors = []
                        bad_responses = []
                        page.on("pageerror", lambda error: page_errors.append(str(error)))
                        page.on(
                            "console",
                            lambda message: page_errors.append(message.text)
                            if message.type == "error"
                            and KNOWN_WEBKIT_WARNING not in message.text
                            else None,
                        )
                        page.on(
                            "response",
                            lambda response: bad_responses.append(
                                {"status": response.status, "url": response.url}
                            )
                            if response.status >= 400 and "/api/" not in response.url
                            else None,
                        )
                        # 统计只在 yijian6.com 上发生。本地出现任何统计请求，说明 host
                        # 判断坏了 —— 上线后测试流量、开发流量都会混进真实数据。
                        analytics_requests = []
                        page.on(
                            "request",
                            lambda request: analytics_requests.append(request.url)
                            if re.search(r"/api/(track|views|stats)", request.url)
                            else None,
                        )
                        if page_name == "universe.html":
                            page.route(
                                "**/api/messages",
                                lambda route: route.fulfill(
                                    status=200,
                                    content_type="application/json",
                                    body="[]",
                                ),
                            )

                        try:
                            page.goto(
                                f"{origin}/{page_name}",
                                wait_until="domcontentloaded",
                                timeout=20_000,
                            )
                            page.wait_for_timeout(150)
                            scroll_full_page(page)
                            page.wait_for_timeout(250)
                            image_results = inspect_images(page)
                            page.evaluate("window.scrollTo(0, 0)")
                            broken_images = [
                                image for image in image_results
                                if not image["complete"]
                                or image["naturalWidth"] <= 0
                                or image["naturalHeight"] <= 0
                                or image["ratioError"] > 0.02
                            ]
                            overflow = page.evaluate(
                                "() => document.documentElement.scrollWidth "
                                "> document.documentElement.clientWidth + 1"
                            )

                            # .main 的初始态是 opacity:0，只有 initPageEnter 会点亮它。
                            # 这条断言存在的唯一理由：那种故障其它检查全抓不到 ——
                            # opacity:0 的页面不横向溢出、不报 console 错误、图片照常
                            # 解码、比例断言照常通过，只是用户什么都看不见。
                            # 超时给到 8s，比开屏动画的 6s CSS 兜底还长，所以「JS 挂了
                            # 但兜底救回来」算通过，「永远不可见」才算失败。
                            visibility_issues = []
                            visible_probe = (
                                "() => { var el = document.getElementById('main');"
                                " return !el || parseFloat("
                                "getComputedStyle(el).opacity) > 0.99; }"
                            )
                            try:
                                page.wait_for_function(visible_probe, timeout=8_000)
                            except Exception:
                                visibility_issues.append(
                                    page.evaluate(
                                        "() => { var el = document.getElementById('main');"
                                        " return el ? '#main stuck at opacity '"
                                        " + getComputedStyle(el).opacity"
                                        " : 'no #main element'; }"
                                    )
                                )

                            # 上面那条问的是「用户最终看得见吗」，css/style.css 的
                            # FAILSAFE 段 6 秒后会把页面强行点亮，所以它现在也会
                            # 放过「initPageEnter 坏了但兜底救回来」。这条补上被
                            # 让出去的那一半：正常路径到底有没有走通。
                            # .visible 只由 initPageEnter 添加，JS 正常时 1 秒内就到。
                            class_probe = (
                                "() => { var el = document.getElementById('main');"
                                " return !el || el.classList.contains('visible'); }"
                            )
                            try:
                                page.wait_for_function(class_probe, timeout=8_000)
                            except Exception:
                                visibility_issues.append(
                                    "#main never got .visible — initPageEnter did not run"
                                    " (page may still be readable via the CSS failsafe)"
                                )

                            if analytics_requests:
                                visibility_issues.append(
                                    f"analytics request outside production: {analytics_requests[0]}"
                                )

                            wechat_issues = []
                            if mode_name == "wechat":
                                wechat_ctx = page.evaluate(
                                    "() => document.documentElement.dataset.browserContext"
                                )
                                if wechat_ctx != "wechat":
                                    wechat_issues.append(
                                        f"data-browser-context should be 'wechat', got '{wechat_ctx}'"
                                    )
                                compat_loaded = page.evaluate(
                                    "() => typeof window.JueCompat === 'object' && window.JueCompat !== null"
                                )
                                if not compat_loaded:
                                    wechat_issues.append("JueCompat not loaded")
                                init_errors = page.evaluate(
                                    "() => typeof window.__jueInitErrors !== 'undefined' ? window.__jueInitErrors : []"
                                )
                                if init_errors:
                                    wechat_issues.append(
                                        f"init errors: {init_errors}"
                                    )

                            search_issues = []
                            if page_name == "minecraft.html" and (width, height) in SEARCH_VIEWPORTS:
                                try:
                                    search_issues = check_search(page, search_term)
                                except Exception as error:
                                    search_issues = [f"search flow failed: {error}"]
                                if analytics_requests:
                                    search_issues.append(
                                        f"analytics request outside production: {analytics_requests[0]}"
                                    )

                            if (overflow or page_errors or bad_responses or search_issues
                                    or broken_images or wechat_issues
                                    or visibility_issues):
                                issues.append(
                                    {
                                        "engine": engine_name,
                                        "mode": mode_name,
                                        "viewport": f"{width}x{height}",
                                        "page": page_name,
                                        "overflow": overflow,
                                        "errors": page_errors + wechat_issues + visibility_issues + search_issues,
                                        "responses": bad_responses,
                                        "images": broken_images,
                                    }
                                )
                        except Exception as error:
                            issues.append(
                                {
                                    "engine": engine_name,
                                    "mode": mode_name,
                                    "viewport": f"{width}x{height}",
                                    "page": page_name,
                                    "exception": str(error),
                                }
                            )
                        finally:
                            page.close()
                    context.close()
            browser.close()

    server.shutdown()
    print(
        json.dumps(
            {
                "checked": len(engine_names) * len(viewports) * len(pages),
                "pages": len(pages),
                "issues": issues,
            },
            ensure_ascii=False,
            indent=2,
        )
    )
    return 1 if issues else 0


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--engines",
        nargs="+",
        choices=["chromium", "firefox", "webkit"],
        default=["chromium", "firefox", "webkit"],
    )
    parser.add_argument("--quick", action="store_true")
    args = parser.parse_args()
    raise SystemExit(run(args.engines, args.quick))
