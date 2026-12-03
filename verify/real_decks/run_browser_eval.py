#!/usr/bin/env python3
"""阶段三：云端公网真实浏览器端到端视觉验收与取证。

在 1440×900 的真实 Chrome 中直接访问 ``http://113.44.129.92:8080/``：
- 10 份核心样本的原稿 vs 编辑稿并排对照截图；
- 文本框单击不误标修改、公式编辑器、编辑保存持久化；
- 互动实验参数前后对比截图；
- 播放器适应页面/翻页/演示与板书检查，统计 console error 与 5xx。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import requests
from playwright.sync_api import Page, sync_playwright

SCRIPT_DIR = Path(__file__).resolve().parent
STATE_PATH = SCRIPT_DIR / ".eval_state.json"
RESULT_PATH = SCRIPT_DIR / "eval_results.json"
EVIDENCE_DIR = SCRIPT_DIR / "evidence"
WORK_DIR = SCRIPT_DIR / ".work"
CORE_DECKS = ["S01", "S02", "S03", "S05", "S06", "S09", "S15", "S19", "B01", "B03"]
INTERACTION_DECKS = ["S01", "S02", "S03", "S19", "B01"]
REVIEW_PAGES = {"S02": 7, "S15": 7, "S19": 14, "B01": 10}
CHART_REVIEW = {"S19": [(14, "XY_SCATTER", None), (27, "PIE", None)],
                "B01": [(20, "BUBBLE", "n_6")]}

LOGS: list[str] = []


def log(message: str) -> None:
    line = f"{datetime.now().strftime('%H:%M:%S')} {message}"
    print(line, flush=True)
    LOGS.append(line)


def load_json(path: Path) -> dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8"))


def save_results(results: dict[str, Any]) -> None:
    RESULT_PATH.write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class Monitor:
    def __init__(self, page: Page) -> None:
        self.page = page
        self.console_errors: list[str] = []
        self.page_errors: list[str] = []
        self.server_errors: list[dict[str, Any]] = []
        self.failed_requests: list[str] = []
        page.on("pageerror", lambda error: self.page_errors.append(str(error)))
        page.on("console", self._on_console)
        page.on("response", self._on_response)
        page.on("requestfailed", lambda request: self.failed_requests.append(f"{request.method} {request.url} {request.failure}"))

    def _on_console(self, message: Any) -> None:
        if message.type != "error":
            return
        text = message.text
        # 访客会话的 401 是未登录探测，属于预期行为，不计为异常。
        if "401 (Unauthorized)" in text:
            return
        self.console_errors.append(text)

    def _on_response(self, response: Any) -> None:
        if response.status >= 500:
            self.server_errors.append({"status": response.status, "url": response.url})
            return
        if response.status >= 400 and "/api/" in response.url and response.status not in (401, 404):
            self.server_errors.append({"status": response.status, "url": response.url})

    def snapshot(self) -> dict[str, Any]:
        return {
            "console_errors": list(self.console_errors),
            "page_errors": list(self.page_errors),
            "server_errors": list(self.server_errors),
            "failed_requests": [item for item in self.failed_requests if "favicon" not in item][:20],
        }


def screenshot(page: Page, name: str) -> str:
    EVIDENCE_DIR.mkdir(exist_ok=True)
    target = EVIDENCE_DIR / f"{name}.png"
    page.screenshot(path=str(target))
    return str(target.relative_to(SCRIPT_DIR)).replace("\\", "/")


def wait_ready(page: Page, timeout: int = 60000) -> None:
    page.wait_for_selector("[data-scene-page]", timeout=timeout)
    page.wait_for_timeout(1200)


def page_url(base: str, material_id: str, page_no: int, mode: str = "work") -> str:
    suffix = f"&mode=edit" if mode == "edit" else ""
    return f"{base}/materials/{material_id}/work?page={page_no}{suffix}"


def chart_editor_check(page: Page, base: str, material_id: str, page_no: int,
                       kind: str, node_id: str | None) -> dict[str, Any]:
    result: dict[str, Any] = {"page_no": page_no, "chart_type": kind, "ok": False}
    try:
        if not open_editor_with_retry(page, page_url(base, material_id, page_no, "edit")):
            raise ValueError("编辑页加载失败")
        selector = '[data-scene-page] [data-node-type="chart"]'
        chart = page.locator(selector + (f'[data-node-id="{node_id}"]' if node_id else "")).first
        # 3D 饼图可能被同页碎片图片部分遮挡，先在图表矩形内找未被遮挡的点再点击。
        box = chart.bounding_box()
        node_id = node_id or chart.get_attribute("data-node-id")
        clear_point = page.evaluate(
            """([box, nodeId]) => {
                for (let fy = 0.2; fy <= 0.81; fy += 0.1) {
                    for (let fx = 0.2; fx <= 0.81; fx += 0.1) {
                        const px = box.x + box.width * fx;
                        const py = box.y + box.height * fy;
                        const top = document.elementFromPoint(px, py);
                        const owner = top && top.closest('[data-node-id]');
                        if (owner && owner.getAttribute('data-node-id') === nodeId) return [px, py];
                    }
                }
                return null;
            }""",
            [{"x": box["x"], "y": box["y"], "width": box["width"], "height": box["height"]}, node_id],
        ) if box else None
        if clear_point:
            page.mouse.click(clear_point[0], clear_point[1])
        else:
            chart.click(timeout=5000)
        chart_type = page.get_by_role("combobox", name="图表类型")
        if not chart_type.count():
            chart.dblclick(timeout=5000)
        label = "图表系列 1 第 1 行" if kind == "PIE" else "图表系列 1 第 1 点 X"
        field = page.get_by_role("spinbutton", name=label)
        field.focus(timeout=5000)
        result["ok"] = chart_type.input_value(timeout=5000) == kind and field.evaluate("el => el === document.activeElement")
    except Exception as exc:  # Keep evidence for the other chart cases.
        result["error"] = f"{type(exc).__name__}: {exc}"
    return result


def deck_pages(results: dict[str, Any]) -> dict[str, list[int]]:
    mapping: dict[str, list[int]] = {}
    for deck in results.get("stage2", {}).get("decks", []):
        experiments = deck.get("experiments", [])
        successful = [int(exp["page_no"]) for exp in experiments if exp.get("ok") and exp.get("page_no")]
        pages = successful or [int(exp["page_no"]) for exp in experiments if exp.get("page_no")]
        mapping[deck["id"]] = pages
    return mapping


def open_editor_with_retry(page: Page, url: str, attempts: int = 2) -> bool:
    for attempt in range(attempts):
        page.goto(url, wait_until="domcontentloaded", timeout=90000)
        try:
            wait_ready(page)
            return True
        except Exception:  # noqa: BLE001
            if attempt == attempts - 1:
                return False
            page.wait_for_timeout(2500)
    return False


def measure_overflow(page: Page) -> dict[str, Any]:
    return page.evaluate(
        """() => ({
            scrollWidth: document.documentElement.scrollWidth,
            clientWidth: document.documentElement.clientWidth,
            scrollHeight: document.documentElement.scrollHeight,
            clientHeight: document.documentElement.clientHeight,
            innerWidth: window.innerWidth,
            innerHeight: window.innerHeight,
        })"""
    )


def viewport_center(page: Page) -> dict[str, float] | None:
    return page.evaluate(
        """() => {
            const el = document.querySelector('[data-fit]') || document.querySelector('[class*="viewport"]');
            if (!el) return null;
            return {
                left: el.scrollLeft,
                top: el.scrollTop,
                scrollWidth: el.scrollWidth,
                clientWidth: el.clientWidth,
                scrollHeight: el.scrollHeight,
                clientHeight: el.clientHeight,
            };
        }"""
    )


def edit_checks(page: Page, deck_id: str) -> dict[str, Any]:
    record: dict[str, Any] = {"text_nodes": 0, "click_undo_disabled": None, "save_clean": None}
    nodes = page.locator('[data-node-id][data-node-type="text"]')
    record["text_nodes"] = nodes.count()
    if nodes.count():
        node = nodes.first
        box = node.bounding_box()
        if box:
            page.mouse.click(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
            page.wait_for_timeout(400)
        undo = page.locator('button[aria-label="撤销编辑"]')
        if undo.count():
            record["click_undo_disabled"] = undo.first.is_disabled()
        record["save_clean"] = page.get_by_text("未保存", exact=True).count() == 0
        page.keyboard.press("Escape")
    return record


def toggle_compare(page: Page) -> bool:
    buttons = page.locator('button:has-text("原稿对照")')
    for index in range(buttons.count()):
        button = buttons.nth(index)
        try:
            if button.is_visible():
                button.click()
                page.wait_for_timeout(900)
                return page.locator('figcaption:has-text("原稿")').count() > 0
        except Exception:  # noqa: BLE001
            continue
    return False


def untoggle_compare(page: Page) -> None:
    buttons = page.locator('button:has-text("原稿对照")')
    for index in range(buttons.count()):
        button = buttons.nth(index)
        try:
            if button.is_visible():
                button.click()
                page.wait_for_timeout(300)
                return
        except Exception:  # noqa: BLE001
            continue


def persistence_test(browser: Any, base: str, session: dict[str, Any], material_id: str, deck_id: str) -> dict[str, Any]:
    """在 S01 的工程包克隆副本上验证双击编辑 → 保存 → 刷新持久化。"""
    record: dict[str, Any] = {"material_id": material_id}
    http = requests.Session()
    http.cookies.set(session.get("cookie_name", "xiangsheng_session"), session["cookie_value"])
    http.headers["X-CSRF-Token"] = session["csrf_token"]
    package = http.get(f"{base}/api/v1/materials/{material_id}/project-package", timeout=(20, 300))
    if package.status_code != 200:
        record["error"] = f"导出工程包失败 HTTP {package.status_code}"
        return record
    imported = http.post(
        f"{base}/api/v1/project-packages/import",
        files={"file": ("persistence.xsproj", package.content, "application/zip")},
        timeout=(20, 300),
    )
    if imported.status_code not in (200, 201):
        record["error"] = f"导入克隆失败 HTTP {imported.status_code}"
        return record
    clone_id = imported.json()["data"]["material_id"]
    record["clone_id"] = clone_id
    context = browser.new_context(viewport={"width": 1440, "height": 900})
    context.add_cookies([
        {"name": session.get("cookie_name", "xiangsheng_session"), "value": session["cookie_value"], "domain": "113.44.129.92", "path": "/"}
    ])
    page = context.new_page()
    monitor = Monitor(page)
    try:
        if not open_editor_with_retry(page, page_url(base, clone_id, 2, "edit")):
            record["error"] = "克隆编辑页未加载"
            return record
        nodes = page.locator('[data-node-id][data-node-type="text"]')
        if not nodes.count():
            record["error"] = "未找到可编辑文本节点"
            return record
        node = nodes.first
        original_text = node.inner_text().strip()
        record["original_text"] = original_text[:80]
        box = node.bounding_box()
        if not box:
            record["error"] = "文本节点无可点击区域"
            return record
        page.mouse.dblclick(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
        page.wait_for_timeout(600)
        editable = page.locator('[contenteditable="true"]')
        record["contenteditable"] = editable.count() > 0
        if editable.count():
            editable.first.click()
            page.keyboard.press("End")
            page.keyboard.type("·评测持久化")
            page.wait_for_timeout(800)
            page.keyboard.press("Control+s")
            page.wait_for_timeout(1500)
            record["dirty_after_save"] = page.get_by_text("未保存", exact=True).count()
            page.reload(wait_until="domcontentloaded", timeout=90000)
            wait_ready(page)
            page.wait_for_timeout(1200)
            record["persisted"] = page.get_by_text("·评测持久化", exact=False).count() > 0
            if record["persisted"]:
                target = page.locator('[data-node-id][data-node-type="text"]').filter(has_text="·评测持久化").first
                if target.count():
                    target_box = target.bounding_box()
                    if target_box:
                        page.mouse.dblclick(target_box["x"] + target_box["width"] / 2, target_box["y"] + target_box["height"] / 2)
                        page.wait_for_timeout(500)
                        editor = page.locator('[contenteditable="true"]').first
                        editor.click()
                        page.keyboard.press("Control+a")
                        page.keyboard.type(original_text)
                        page.wait_for_timeout(500)
                        page.keyboard.press("Control+s")
                        page.wait_for_timeout(1500)
                        page.reload(wait_until="domcontentloaded", timeout=90000)
                        wait_ready(page)
                        record["restored"] = page.get_by_text("·评测持久化", exact=False).count() == 0
        screenshot(page, f"{deck_id}_persistence")
    except Exception as exc:  # noqa: BLE001
        record["error"] = f"{type(exc).__name__}: {exc}"
    finally:
        record["monitor"] = monitor.snapshot()
        context.close()
        http.delete(f"{base}/api/v1/materials/{clone_id}", timeout=(20, 60))
    return record


def formula_editor_test(browser: Any, base: str, session: dict[str, Any]) -> dict[str, Any]:
    record: dict[str, Any] = {}
    http = requests.Session()
    http.cookies.set(session.get("cookie_name", "xiangsheng_session"), session["cookie_value"])
    http.headers["X-CSRF-Token"] = session["csrf_token"]
    response = http.post(f"{base}/api/v1/materials/blank", json={"title": "评测-公式编辑器", "template_id": "blank"}, timeout=(20, 60))
    if response.status_code not in (200, 201):
        record["error"] = f"创建空白课件失败 HTTP {response.status_code}"
        return record
    material_id = response.json()["data"]["material_id"]
    record["material_id"] = material_id
    context = browser.new_context(viewport={"width": 1440, "height": 900})
    context.add_cookies([
        {"name": session.get("cookie_name", "xiangsheng_session"), "value": session["cookie_value"], "domain": "113.44.129.92", "path": "/"}
    ])
    page = context.new_page()
    monitor = Monitor(page)
    try:
        if not open_editor_with_retry(page, page_url(base, material_id, 1, "edit")):
            record["error"] = "空白课件编辑页未加载"
            return record
        button = page.locator('button[aria-label="插入公式"]').first
        record["formula_button"] = button.count() > 0
        if button.count():
            button.click()
            try:
                page.wait_for_selector('[aria-label="公式构建器"]', timeout=8000)
            except Exception:  # noqa: BLE001
                pass
            record["popover"] = page.locator('[aria-label="公式构建器"]').count() > 0
            record["latex_input"] = page.locator('[aria-label="LaTeX 公式"]').count() > 0
            record["katex_preview"] = page.locator('[aria-label="公式预览"]').count() > 0
            if record["latex_input"]:
                textarea = page.locator('[aria-label="LaTeX 公式"]').first
                textarea.fill(r"\frac{a}{b}")
                page.wait_for_timeout(500)
                screenshot(page, "formula_editor")
                record["preview_svg"] = page.locator('[aria-label="公式预览"] svg, [aria-label="公式预览"] .katex').count()
    except Exception as exc:  # noqa: BLE001
        record["error"] = f"{type(exc).__name__}: {exc}"
    finally:
        record["monitor"] = monitor.snapshot()
        context.close()
        http.delete(f"{base}/api/v1/materials/{material_id}", timeout=(20, 60))
    return record


def interaction_experiment(browser: Any, base: str, session: dict[str, Any], deck_id: str, material_id: str, page_no: int) -> dict[str, Any]:
    record: dict[str, Any] = {"deck_id": deck_id, "page_no": page_no}
    context = browser.new_context(viewport={"width": 1440, "height": 900})
    context.add_cookies([
        {"name": session.get("cookie_name", "xiangsheng_session"), "value": session["cookie_value"], "domain": "113.44.129.92", "path": "/"}
    ])
    page = context.new_page()
    monitor = Monitor(page)
    try:
        if not open_editor_with_retry(page, page_url(base, material_id, page_no, "edit")):
            record["error"] = "编辑页加载失败"
            return record
        generate = page.locator('button:has-text("生成实验")')
        record["generate_button"] = generate.count() > 0
        if not generate.count():
            record["error"] = "未找到「生成实验」入口"
            return record
        generate.first.click()
        player = page.locator('[aria-label="交互演示播放器"]')
        try:
            player.first.wait_for(state="visible", timeout=180000)
        except Exception:  # noqa: BLE001
            pass
        record["player_present"] = player.count() > 0
        if not player.count():
            record["error"] = "生成实验弹窗未出现可交互播放器"
            return record
        pause = page.locator('button:has-text("暂停")')
        if pause.count():
            try:
                pause.first.click()
                page.wait_for_timeout(300)
            except Exception:  # noqa: BLE001
                pass
        before = screenshot(page, f"{deck_id}_lab_p{page_no}_before")
        view = player.locator('svg[aria-label="专用视图"]').first
        if view.count():
            record["view_layout"] = view.evaluate("""svg => {
                const stage = svg.getBoundingClientRect();
                const elements = [...svg.querySelectorAll('path,rect,line,circle,polygon,polyline')]
                    .filter(node => node.parentElement !== svg && !node.closest('defs,[data-ast-drag-handle]'))
                    .map(node => node.getBoundingClientRect())
                    .filter(box => box.width * box.height > 0 &&
                        box.right >= stage.left && box.left <= stage.right &&
                        box.bottom >= stage.top && box.top <= stage.bottom);
                if (!elements.length || !stage.width || !stage.height) return null;
                const span = (start, end) => Math.max(...elements.map(box => box[end])) -
                    Math.min(...elements.map(box => box[start]));
                return {width: span('left','right') / stage.width, height: span('top','bottom') / stage.height};
            }""")
        sliders = player.locator('input[type="range"]')
        record["slider_count"] = sliders.count()
        texts_before = player.inner_text()
        param_slider = None
        for index in range(sliders.count()):
            candidate = sliders.nth(index)
            candidate_label = candidate.get_attribute("aria-label") or ""
            if "演示进度" not in candidate_label:
                param_slider = candidate
                break
        if param_slider is not None:
            slider = param_slider
            label = slider.get_attribute("aria-label")
            record["slider_label"] = label
            value = slider.input_value()
            record["slider_before"] = value
            slider.focus()
            slider.press("End")
            page.wait_for_timeout(800)
            if slider.input_value() == value:
                for _ in range(6):
                    slider.press("ArrowRight")
                page.wait_for_timeout(500)
            record["slider_after"] = slider.input_value()
        after = screenshot(page, f"{deck_id}_lab_p{page_no}_after")
        texts_after = player.inner_text()
        record["before_shot"] = before
        record["after_shot"] = after
        record["text_changed"] = texts_before != texts_after
        record["text_after_sample"] = texts_after[:500]
        record["ok"] = param_slider is not None and record.get("slider_before") != record.get("slider_after")
    except Exception as exc:  # noqa: BLE001
        record["error"] = f"{type(exc).__name__}: {exc}"
    finally:
        record["monitor"] = monitor.snapshot()
        context.close()
    return record


def main() -> int:
    parser = argparse.ArgumentParser(description="真实课件阶段三浏览器验收")
    parser.add_argument("--base-url", default="http://113.44.129.92:8080")
    parser.add_argument("--only", default="")
    options = parser.parse_args()
    only = {item.strip().upper() for item in options.only.split(",") if item.strip()}
    base = options.base_url.rstrip("/")
    if not RESULT_PATH.is_file() or not STATE_PATH.is_file():
        log("缺少阶段一/二结果，无法执行浏览器验收")
        return 2
    state = load_json(STATE_PATH)
    results = load_json(RESULT_PATH)
    stage1 = {deck["id"]: deck for deck in results.get("stage1", {}).get("decks", [])}
    pages_map = deck_pages(results)
    session = state["session"]
    stage3: dict[str, Any] = results.setdefault("stage3", {})
    stage3.setdefault("decks", [])
    stage3["started_at"] = stage3.get("started_at") or now_iso()
    existing = {item["id"]: item for item in stage3["decks"] if item.get("id")}
    EVIDENCE_DIR.mkdir(exist_ok=True)

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel="chrome", headless=True)
        for deck_id in CORE_DECKS:
            deck = stage1.get(deck_id)
            if not deck or not deck.get("material_id"):
                continue
            if only and deck_id not in only:
                continue
            if deck_id in existing and existing[deck_id].get("finished_at"):
                continue
            material_id = deck["material_id"]
            pages = pages_map.get(deck_id) or []
            core_page = REVIEW_PAGES.get(deck_id) or (pages[0] if pages else (2 if (deck.get("expected_pages") or 0) > 1 else 1))
            log(f"===== [{deck_id}] 浏览器验收 p{core_page} =====")
            context = browser.new_context(viewport={"width": 1440, "height": 900})
            context.add_cookies([
                {"name": session.get("cookie_name", "xiangsheng_session"), "value": session["cookie_value"], "domain": "113.44.129.92", "path": "/"}
            ])
            page = context.new_page()
            monitor = Monitor(page)
            record: dict[str, Any] = {
                "id": deck_id,
                "material_id": material_id,
                "core_page": core_page,
                "started_at": now_iso(),
            }
            try:
                # 编辑器：核心页
                if not open_editor_with_retry(page, page_url(base, material_id, core_page, "edit")):
                    record["error"] = "编辑页加载失败"
                else:
                    record["editor_loaded"] = True
                    record["editor_shot"] = screenshot(page, f"{deck_id}_p{core_page}_editor")
                    record["edit_checks"] = edit_checks(page, deck_id)
                    if toggle_compare(page):
                        record["compare_ok"] = True
                        record["compare_shot"] = screenshot(page, f"{deck_id}_p{core_page}_compare")
                        untoggle_compare(page)
                    else:
                        record["compare_ok"] = False

                    # 编辑页适应页面与居中
                    fit = page.locator('button[aria-label="适应页面"]')
                    if fit.count():
                        fit.first.click()
                        page.wait_for_timeout(500)
                    record["editor_overflow"] = measure_overflow(page)
                    record["editor_center"] = viewport_center(page)

                # 播放器与演示
                page.goto(page_url(base, material_id, core_page), wait_until="domcontentloaded", timeout=90000)
                page.wait_for_timeout(2500)
                record["player_overflow_initial"] = measure_overflow(page)
                fit = page.locator('button[aria-label="适应页面"]')
                if fit.count():
                    fit.first.click()
                    page.wait_for_timeout(600)
                record["player_overflow_fit"] = measure_overflow(page)
                record["player_center"] = viewport_center(page)
                next_button = page.locator('button[aria-label="下一页"]')
                if next_button.count():
                    if next_button.first.is_enabled():
                        next_button.first.click()
                        page.locator(f'[aria-label="幻灯片第 {core_page + 1} 页"]:visible').first.wait_for(timeout=8000)
                        record["page_flip_ok"] = True
                    else:
                        record["page_flip_ok"] = True
                        record["page_flip_note"] = "末页无需翻页"
                record["player_shot"] = screenshot(page, f"{deck_id}_p{core_page}_player")
                present = page.locator('button[aria-label="演示"]')
                if present.count():
                    present.first.click()
                    page.wait_for_timeout(1200)
                    page.keyboard.press("ArrowRight")
                    page.wait_for_timeout(800)
                    record["present_shot"] = screenshot(page, f"{deck_id}_present")
                    page.keyboard.press("Escape")
                    page.wait_for_timeout(600)
                    record["present_ok"] = True
                if deck_id in CHART_REVIEW:
                    record["chart_editor"] = [chart_editor_check(page, base, material_id, *case)
                                              for case in CHART_REVIEW[deck_id]]
            except Exception as exc:  # noqa: BLE001
                record["error"] = f"{type(exc).__name__}: {exc}"
            finally:
                record["monitor"] = monitor.snapshot()
                context.close()
                record["finished_at"] = now_iso()
                stage3["decks"] = [item for item in stage3["decks"] if item.get("id") != deck_id]
                stage3["decks"].append(record)
                stage3["decks"].sort(key=lambda item: CORE_DECKS.index(item["id"]) if item["id"] in CORE_DECKS else 99)
                save_results(results)

        # 互动实验前后对比
        stage3.setdefault("interactions", [])
        existing_interactions = {
            item.get("deck_id") for item in stage3["interactions"]
            if isinstance(item, dict)
            and item.get("ok")
            and "演示进度" not in (item.get("slider_label") or "")
            and item.get("slider_before") != item.get("slider_after")
        }
        for deck_id in INTERACTION_DECKS:
            if only and deck_id not in only:
                continue
            if deck_id in existing_interactions:
                continue
            deck = stage1.get(deck_id)
            pages = pages_map.get(deck_id) or []
            if not deck or not deck.get("material_id") or not pages:
                continue
            page_no = {"S02": 7, "B01": 10}.get(deck_id, pages[0])
            log(f"===== 互动实验前后对比 [{deck_id}] p{page_no} =====")
            record = interaction_experiment(browser, base, session, deck_id, deck["material_id"], page_no)
            stage3["interactions"] = [
                item for item in stage3["interactions"] if item.get("deck_id") != deck_id
            ]
            stage3["interactions"].append(record)
            save_results(results)

        # B01 第 10 页构图复核：画面主体需占据舞台至少 55% 宽高，消除“缩在左角”回归。
        b01 = next((item for item in stage3.get("interactions") or []
                    if item.get("deck_id") == "B01" and item.get("page_no") == 10), {})
        if b01:
            layout = b01.get("view_layout") or {}
            stage3["visual_review"] = {
                "B01_p10_layout": layout,
                "B01_p10_ok": bool(b01.get("ok") and layout.get("width", 0) >= 0.55
                                   and layout.get("height", 0) >= 0.55),
            }
            save_results(results)

        # 编辑持久化（克隆副本，不污染原始语料）
        if not stage3.get("persistence"):
            s01 = stage1.get("S01")
            if s01 and s01.get("material_id"):
                log("===== 编辑保存持久化测试（S01 克隆）=====")
                stage3["persistence"] = persistence_test(browser, base, session, s01["material_id"], "S01")
                save_results(results)

        # 公式编辑器（若真实样本无 $...$ 公式节点，则用空白课件验证 UI 能力）
        if not stage3.get("formula") or not (stage3.get("formula") or {}).get("latex_input"):
            log("===== 公式编辑器验证 =====")
            stage3["formula"] = formula_editor_test(browser, base, session)
            save_results(results)

        browser.close()

    stage3["finished_at"] = now_iso()
    save_results(results)
    log("阶段三完成，截图目录：verify/real_decks/evidence/")
    (SCRIPT_DIR / "browser_eval.log").write_text("\n".join(LOGS), encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.exit(main())
