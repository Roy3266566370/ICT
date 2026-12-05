#!/usr/bin/env python3
"""阶段三：全屏画布 AI 创作三件套与多模态输入压测（深度验证）。

按 ``verify/workshop_canvas/EVAL_PLAN.md``，串行调用云端真实 MaaS 接口：
- ``ai-compose`` 6 道跨学科命题 → 串行 forge 智能积木 → 存为临时作品 → 浏览器真实渲染；
- ``ai-rule-block`` 4 道公式命题 → Node 沙箱灌入 8 个验算点，与 Python 真值比对；
- ``ai-rule-fuse`` + ``summarize-composite`` 2 组 → 融合前后 4 个等价点；
- ``ink-to-node`` 3 组笔画 + 商业模板 TSV 粘贴 2 组。

所有 AI 调用严格串行，会话内配额用满前自动轮换新会话，并记录每次调用。

用法::

    py -3.11 verify/workshop_canvas/run_ai_canvas_eval.py --base-url http://113.44.129.92:8080
"""
from __future__ import annotations

import argparse
from collections.abc import Mapping
import json
import math
import re
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from statistics import median
from typing import Any
from urllib.parse import urlparse

import requests
from playwright.sync_api import Browser, BrowserContext, Error as PlaywrightError, Page, Playwright
from playwright.sync_api import TimeoutError as PlaywrightTimeout, sync_playwright

SCRIPT_DIR = Path(__file__).resolve().parent
PROBLEMS_PATH = SCRIPT_DIR / "TEST_PROBLEMS.json"
RESULT_PATH = SCRIPT_DIR / "eval_results.json"
LOG_PATH = SCRIPT_DIR / "stage3_ai.log"
EVIDENCE_DIR = SCRIPT_DIR / "evidence"
WORK_DIR = SCRIPT_DIR / ".work"
ANOMALY_RE = re.compile(r"(?<![\w.-])(NaN|Infinity|-Infinity|undefined)(?![\w.-])")
AI_CALLS_PER_SESSION = 16
LOG_LINES: list[str] = []

#: 与前端 buildComposeCatalog 等价的常见积木目录（客户端注册表，非测试数据）。
COMPOSE_CATALOG: list[dict[str, Any]] = [
    {"type": "slider", "title": "滑杆源", "inputs": [], "outputs": [{"id": "out", "label": "v", "kind": "scalar"}]},
    {"type": "ticker", "title": "时间源", "inputs": [], "outputs": [{"id": "out", "label": "t", "kind": "scalar"}]},
    {"type": "functionSource", "title": "函数源", "inputs": [], "outputs": [{"id": "out", "label": "f(x)", "kind": "function"}]},
    {"type": "functionPlot", "title": "函数图像", "inputs": [{"id": "in", "label": "f(x)", "kind": "function"}, {"id": "x", "label": "x₀", "kind": "scalar"}], "outputs": []},
    {"type": "derivative", "title": "导数切线", "inputs": [{"id": "in", "label": "f(x)", "kind": "function"}, {"id": "x", "label": "x₀", "kind": "scalar"}], "outputs": [{"id": "out", "label": "斜率", "kind": "scalar"}]},
    {"type": "integral", "title": "黎曼积分", "inputs": [{"id": "in", "label": "f(x)", "kind": "function"}], "outputs": [{"id": "out", "label": "数值参考", "kind": "scalar"}]},
    {"type": "matrixSource", "title": "矩阵源", "inputs": [], "outputs": [{"id": "out", "label": "A", "kind": "matrix2"}]},
    {"type": "rotor", "title": "旋转器", "inputs": [{"id": "in", "label": "t", "kind": "scalar"}], "outputs": [{"id": "out", "label": "R", "kind": "matrix2"}]},
    {"type": "matmul", "title": "乘法器", "inputs": [{"id": "A", "label": "A", "kind": "matrix2"}, {"id": "B", "label": "B", "kind": "matrix2"}], "outputs": [{"id": "out", "label": "A×B", "kind": "matrix2"}]},
    {"type": "transformView", "title": "变换视图", "inputs": [{"id": "in", "label": "A", "kind": "matrix2"}], "outputs": []},
    {"type": "detGauge", "title": "det 仪表", "inputs": [{"id": "in", "label": "A", "kind": "matrix2"}], "outputs": []},
    {"type": "eigRead", "title": "特征值读数", "inputs": [{"id": "in", "label": "A", "kind": "matrix2"}], "outputs": []},
    {"type": "squareView", "title": "像的形状", "inputs": [{"id": "in", "label": "A", "kind": "matrix2"}], "outputs": []},
    {"type": "springOsc", "title": "弹簧振子", "inputs": [{"id": "t", "label": "t", "kind": "scalar"}], "outputs": [{"id": "out", "label": "body", "kind": "body"}]},
    {"type": "trailView", "title": "轨迹仪", "inputs": [{"id": "in", "label": "body", "kind": "body"}], "outputs": []},
    {"type": "energyMeter", "title": "能量表", "inputs": [{"id": "in", "label": "body", "kind": "body"}], "outputs": []},
    {"type": "rlcCircuitLab", "title": "RC / RLC 示波器", "inputs": [{"id": "freq", "label": "激励频率", "kind": "scalar"}], "outputs": [{"id": "out", "label": "波形", "kind": "series"}]},
    {"type": "optimizerArena", "title": "优化器竞技场", "inputs": [{"id": "loss", "label": "损失函数", "kind": "function"}], "outputs": []},
    {"type": "universalStageView", "title": "通用多形态舞台", "inputs": [{"id": "in", "label": "数值、序列或实验数据", "kind": "scalar|series|customFrames"}], "outputs": []},
    {"type": "bizTableSource", "title": "业务表格源", "inputs": [], "outputs": [{"id": "out", "label": "数据序列", "kind": "series"}]},
    {"type": "bizGrowthSource", "title": "增长曲线源", "inputs": [], "outputs": [{"id": "out", "label": "数据序列", "kind": "series"}]},
    {"type": "bizScenarioFork", "title": "情景分叉器", "inputs": [{"id": "in", "label": "序列", "kind": "series"}], "outputs": [{"id": "out", "label": "分叉", "kind": "series"}]},
    {"type": "bizDiscountOp", "title": "折现器", "inputs": [{"id": "in", "label": "序列", "kind": "series"}], "outputs": [{"id": "out", "label": "现值", "kind": "scalar"}]},
    {"type": "bizWaterfallView", "title": "瀑布图", "inputs": [{"id": "in", "label": "序列", "kind": "series"}], "outputs": []},
]


def log(message: str) -> None:
    line = f"{datetime.now().strftime('%H:%M:%S')} {message}"
    print(line, flush=True)
    LOG_LINES.append(line)


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def load_results() -> dict[str, Any]:
    if RESULT_PATH.exists():
        try:
            return json.loads(RESULT_PATH.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            return {}
    return {}


def save_results(results: dict[str, Any]) -> None:
    RESULT_PATH.write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")


def response_trace(headers: Mapping[str, str], body: dict[str, Any]) -> dict[str, Any]:
    return {
        "request_id": headers.get("x-request-id") or body.get("request_id"),
        "server": headers.get("server"),
        "via": headers.get("via"),
        "retry_after": headers.get("retry-after"),
    }


def launch_browser(playwright: Playwright, *, direct: bool) -> Browser:
    args = ["--no-proxy-server"] if direct else []
    return playwright.chromium.launch(channel="chrome", headless=True, args=args)


class Cloud:
    def __init__(self, base_url: str, *, direct: bool = False) -> None:
        self.base = base_url.rstrip("/")
        self.session = requests.Session()
        self.session.trust_env = not direct
        self.session_id = ""
        self.csrf = ""
        self.ai_calls: list[dict[str, Any]] = []
        self.calls_in_session = 0
        self.sessions: list[str] = []
        self.new_session()

    def new_session(self) -> None:
        response = self.session.post(f"{self.base}/api/v1/sessions", timeout=30)
        response.raise_for_status()
        data = response.json()["data"]
        self.session_id = data["session_id"]
        self.csrf = data["csrf_token"]
        self.calls_in_session = 0
        self.sessions.append(self.session_id)
        log(f"新会话 {self.session_id}（AI 调用 {len(self.ai_calls)} 次）")

    def post(self, path: str, payload: dict[str, Any], timeout: float = 120) -> requests.Response:
        return self.session.post(
            self.base + path,
            json=payload,
            headers={"X-CSRF-Token": self.csrf, "Origin": self.base},
            timeout=timeout,
        )

    def get(self, path: str, timeout: float = 60) -> requests.Response:
        return self.session.get(self.base + path, timeout=timeout)

    def delete(self, path: str, timeout: float = 60) -> requests.Response:
        return self.session.delete(
            self.base + path,
            headers={"X-CSRF-Token": self.csrf, "Origin": self.base},
            timeout=timeout,
        )

    def ai_call(self, endpoint: str, payload: dict[str, Any], *, timeout: float = 240) -> tuple[requests.Response, float]:
        if self.calls_in_session >= AI_CALLS_PER_SESSION:
            self.new_session()
        started = time.monotonic()
        client_timeout = False
        try:
            response = self.post(endpoint, payload, timeout=timeout)
        except requests.Timeout:
            client_timeout = True
            response = requests.Response()
            response.status_code = 504
            response._content = b'AI request timed out'
            response.encoding = "utf-8"
        elapsed = round(time.monotonic() - started, 2)
        self.calls_in_session += 1
        record = {
            "endpoint": endpoint,
            "session_id": self.session_id,
            "http": response.status_code,
            "elapsed_s": elapsed,
            "at": now_iso(),
            "client_timeout": client_timeout,
        }
        try:
            parsed = response.json()
            body = parsed if isinstance(parsed, dict) else {}
        except ValueError:
            body = {}
        record.update(response_trace(response.headers, body))
        error = body.get("error")
        if response.status_code != 200:
            record["error_code"] = error.get("code") if isinstance(error, dict) else None
            message = error.get("message") if isinstance(error, dict) else None
            record["error"] = message or response.text[:200] or f"HTTP {response.status_code}（空响应）"
        self.ai_calls.append(record)
        log(f"AI {endpoint.split('/')[-1]} -> HTTP {response.status_code} ({elapsed}s, 会话第 {self.calls_in_session} 次)")
        time.sleep(1.6)
        return response, elapsed


# ---------------------------------------------------------------------------
# AI 载荷与画布文档
# ---------------------------------------------------------------------------


def payload_ok(payload: dict[str, Any], *, require_controls: bool = True,
               require_presets: bool = True) -> tuple[bool, str]:
    if not isinstance(payload, dict):
        return False, "载荷不是对象"
    code = payload.get("code")
    if not isinstance(code, str) or not re.search(r"function\s+run\s*\(", code):
        return False, "缺少 run 函数"
    controls = payload.get("controls")
    if require_controls and (not isinstance(controls, list) or not controls):
        return False, "缺少 controls"
    if not isinstance(controls, list):
        return False, "controls 结构非法"
    if require_presets and len(payload.get("presets") or []) < 2:
        return False, "缺少 2–3 组 presets"
    if not payload.get("verificationNote"):
        return False, "缺少 verificationNote"
    if not isinstance(payload.get("inputs", []), list) or not isinstance(payload.get("outputs", []), list):
        return False, "inputs/outputs 结构非法"
    return True, ""


def build_compose_doc(plan: dict[str, Any], forged: dict[str, dict[str, Any]]) -> dict[str, Any]:
    nodes: list[dict[str, Any]] = []
    id_by_ref: dict[str, str] = {}
    supported = {
        "aiRuleBlock", "slider", "universalStageView", "ticker", "textNote", "latexNote",
        "functionSource", "functionPlot", "derivative", "integral", "matrixSource", "rotor",
        "matmul", "transformView", "detGauge", "squareView", "eigRead", "quiz", "spark",
        "springOsc", "projectile", "pendulum", "trailView", "energyMeter",
        "rlcCircuitLab", "optimizerArena", "emFieldSource", "opticsBench", "thermoCycle",
        "bizTableSource", "bizGrowthSource", "bizScenarioFork", "bizDiscountOp", "bizWaterfallView",
    }
    for index, spec in enumerate(plan.get("add_nodes") or []):
        node_type = str(spec.get("type") or "")
        ref = str(spec.get("ref") or f"n{index}")
        if node_type == "aiRuleBlock":
            payload = forged.get(ref)
            if not payload:
                continue
            params = {
                str(control.get("key")): float(control.get("value") or 0)
                for control in payload.get("controls") or []
                if control.get("key")
            }
            node = {
                "id": f"n{index + 1}", "type": "aiRuleBlock",
                "x": 80 + (index % 3) * 420, "y": 80 + (index // 3) * 460,
                "params": params,
                "payload": json.dumps(payload, ensure_ascii=False),
                "text": str(spec.get("text") or payload.get("defaultText") or ""),
            }
        elif node_type in supported:
            params = {k: float(v) for k, v in (spec.get("params") or {}).items()
                      if isinstance(v, (int, float)) and not isinstance(v, bool)}
            if node_type == "slider":
                params.setdefault("v", 0.5)
                params.setdefault("min", 0)
                params.setdefault("max", 1)
                params.setdefault("step", 0.01)
            node = {
                "id": f"n{index + 1}", "type": node_type,
                "x": 80 + (index % 3) * 420, "y": 80 + (index // 3) * 460,
                "params": params,
            }
            if spec.get("text") is not None:
                node["text"] = str(spec["text"])
            elif spec.get("label"):
                node["text"] = str(spec["label"])
        else:
            continue
        id_by_ref[ref] = node["id"]
        nodes.append(node)
    wires: list[dict[str, Any]] = []
    for index, wire in enumerate(plan.get("wires") or []):
        source = id_by_ref.get(str(wire.get("from")))
        target = id_by_ref.get(str(wire.get("to")))
        if not source or not target or source == target:
            continue
        wires.append({
            "id": f"w{index + 1}", "from": source,
            "fromPort": str(wire.get("fromPort") or "out"),
            "to": target, "toPort": str(wire.get("toPort") or "in"),
        })
    return {
        "version": 1,
        "title": str(plan.get("title") or "AI 搭实验")[:120],
        "nodes": nodes,
        "wires": wires,
        "strokes": [],
        "zoom": 1,
    }


# ---------------------------------------------------------------------------
# 规则代码 Node 沙箱执行与数值提取
# ---------------------------------------------------------------------------

NODE_RUNNER = r"""
const fs = require('fs');
let raw = '';
process.stdin.on('data', chunk => { raw += chunk; });
process.stdin.on('end', () => {
  let request;
  try { request = JSON.parse(raw); } catch (error) {
    console.log(JSON.stringify({ ok: false, error: 'BAD_INPUT' }));
    return;
  }
  try {
    const factory = new Function('input', '"use strict";\n' + request.code + '\nreturn run(input);');
    const output = factory(request.input);
    console.log(JSON.stringify({ ok: true, output }));
  } catch (error) {
    console.log(JSON.stringify({ ok: false, error: String((error && error.stack) || error) }));
  }
});
"""


def run_rule(code: str, params: dict[str, float], inputs: dict[str, float]) -> dict[str, Any]:
    payload = {
        "code": code,
        "input": {
            "text": "",
            "params": {**params, **inputs},
            "upstream": [],
            "inputs": {key: {"kind": "scalar", "v": value} for key, value in inputs.items()},
            "rand": 0.5,
        },
    }
    with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False, encoding="utf-8") as handle:
        handle.write(NODE_RUNNER)
        runner_path = handle.name
    try:
        completed = subprocess.run(
            ["node", runner_path], input=json.dumps(payload), capture_output=True,
            text=True, timeout=8, encoding="utf-8",
        )
        if completed.returncode != 0:
            return {"ok": False, "error": completed.stderr[:600]}
        return json.loads(completed.stdout.strip().splitlines()[-1])
    except (subprocess.TimeoutExpired, json.JSONDecodeError) as exc:
        return {"ok": False, "error": f"{type(exc).__name__}: {exc}"}
    finally:
        Path(runner_path).unlink(missing_ok=True)


def numeric_leaves(value: Any, path: str = "") -> list[tuple[str, float]]:
    leaves: list[tuple[str, float]] = []
    if isinstance(value, dict):
        for key, item in value.items():
            leaves.extend(numeric_leaves(item, f"{path}.{key}" if path else str(key)))
    elif isinstance(value, (list, tuple)):
        for index, item in enumerate(value[:80]):
            leaves.extend(numeric_leaves(item, f"{path}[{index}]"))
    elif isinstance(value, (int, float)) and not isinstance(value, bool):
        number = float(value)
        if math.isfinite(number):
            leaves.append((path, number))
    return leaves


def find_output(output: Any, key: str, *, allow_value: bool = False) -> tuple[float | None, str | None]:
    leaves = numeric_leaves(output)
    matches = [(path, value) for path, value in leaves
               if path.split(".")[-1].split("[")[0] == key]
    if matches:
        matches.sort(key=lambda item: (len(item[0]), item[0]))
        path, value = matches[0]
        return value, path
    if allow_value:
        # 约定“首个标量写入 data.value”，用于模型未给键名时的主结果回退。
        for path, value in leaves:
            if path == "data.value" or path.endswith(".data.value"):
                return value, path
    return None, None


# ---------------------------------------------------------------------------
# 浏览器验证
# ---------------------------------------------------------------------------


class Monitor:
    def __init__(self, page: Page) -> None:
        self.console_errors: list[str] = []
        self.page_errors: list[str] = []
        self.server_errors: list[dict[str, Any]] = []
        page.on("pageerror", lambda error: self.page_errors.append(str(error)))
        page.on("console", self._on_console)
        page.on("response", self._on_response)

    def _on_console(self, message: Any) -> None:
        if message.type == "error" and "401 (Unauthorized)" not in message.text:
            self.console_errors.append(message.text)

    def _on_response(self, response: Any) -> None:
        if response.status >= 500:
            self.server_errors.append({"status": response.status, "url": response.url})
        elif response.status >= 400 and "/api/" in response.url and response.status not in (401, 404):
            self.server_errors.append({"status": response.status, "url": response.url})

    def snapshot(self) -> dict[str, Any]:
        return {
            "console_errors": list(self.console_errors),
            "page_errors": list(self.page_errors),
            "server_errors": list(self.server_errors),
        }


def open_browser_context(browser: Browser, base: str, session_id: str) -> BrowserContext:
    context = browser.new_context(viewport={"width": 1440, "height": 900})
    host = urlparse(base).hostname or "113.44.129.92"
    context.add_cookies([{
        "name": "xiangsheng_session", "value": session_id, "domain": host, "path": "/",
        "httpOnly": True, "sameSite": "Lax",
    }])
    return context


def wait_canvas(page: Page, timeout: int = 60000) -> str:
    deadline = time.monotonic() + timeout / 1000
    mode = "unknown"
    while time.monotonic() < deadline:
        if page.locator("[data-instrument-stage]").count():
            mode = "instrument"
            break
        if page.locator("[data-canvas-viewport]").count():
            mode = "compose"
            break
        page.wait_for_timeout(250)
    page.wait_for_timeout(1500)
    return mode


def set_native_value(locator: Any, value: str) -> None:
    locator.evaluate(
        """(el, value) => {
            const proto = el instanceof HTMLTextAreaElement
                ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            if (setter) setter.call(el, value); else el.value = value;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
        }""",
        value,
    )


def interact(page: Page) -> dict[str, Any]:
    body_before = page.locator("body").inner_text(timeout=15000)
    stage_before = page.locator("[data-canvas-viewport], [data-instrument-stage]").first.inner_html(timeout=15000) \
        if page.locator("[data-canvas-viewport], [data-instrument-stage]").count() else ""
    sliders = page.locator("input[type=range]:not([disabled])")
    for index in range(min(sliders.count(), 4)):
        slider = sliders.nth(index)
        try:
            current = slider.input_value()
            label = slider.get_attribute("aria-label") or f"range#{index}"
            minimum, maximum = slider.get_attribute("min"), slider.get_attribute("max")
            target = (maximum if abs(float(current) - float(maximum)) > 1e-9 else minimum) \
                if minimum is not None and maximum is not None else float(current) + 1
            set_native_value(slider, str(target))
            page.wait_for_timeout(1000)
            stage_after = page.locator("[data-canvas-viewport], [data-instrument-stage]").first.inner_html(timeout=15000) \
                if page.locator("[data-canvas-viewport], [data-instrument-stage]").count() else ""
            if page.locator("body").inner_text(timeout=15000) != body_before or stage_after != stage_before:
                return {"ok": True, "control": f"slider:{label}", "before": current, "after": str(target)}
        except Exception:  # noqa: BLE001
            continue
    numbers = page.locator("input[type=number]:not([disabled])")
    for index in range(min(numbers.count(), 4)):
        field = numbers.nth(index)
        try:
            current = field.input_value()
            label = field.get_attribute("aria-label") or f"number#{index}"
            step = field.get_attribute("step") or "1"
            try:
                target = float(current or 0) + max(float(step), 0.1)
            except ValueError:
                target = 1
            set_native_value(field, str(target))
            page.wait_for_timeout(1000)
            stage_after = page.locator("[data-canvas-viewport], [data-instrument-stage]").first.inner_html(timeout=15000) \
                if page.locator("[data-canvas-viewport], [data-instrument-stage]").count() else ""
            if page.locator("body").inner_text(timeout=15000) != body_before or stage_after != stage_before:
                return {"ok": True, "control": f"number:{label}", "before": current, "after": str(target)}
        except Exception:  # noqa: BLE001
            continue
    presets = page.locator("[aria-label='情景预设'] button:not([disabled])")
    if presets.count():
        try:
            label = presets.first.inner_text().strip()[:40]
            presets.first.click(timeout=5000)
            page.wait_for_timeout(1000)
            if page.locator("body").inner_text(timeout=15000) != body_before:
                return {"ok": True, "control": f"preset:{label}"}
        except Exception:  # noqa: BLE001
            pass
    # 卡片态只读的节点（如 matrixSource）通过“检查模块”打开完整参数面板后再调参。
    inspect = page.locator("[aria-label='检查模块']").first
    if inspect.count():
        try:
            inspect.click(timeout=5000)
            page.wait_for_timeout(800)
            aside = page.locator("aside[aria-label='结果与参数']")
            panel_before = aside.inner_text(timeout=15000)
            fields = aside.locator(
                "input[type=range]:not([disabled]), input[type=number]:not([disabled]), "
                "input[inputmode='decimal']:not([disabled])")
            for index in range(min(fields.count(), 4)):
                field = fields.nth(index)
                current = field.input_value()
                label = field.get_attribute("aria-label") or f"inspector#{index}"
                try:
                    target = float(current or 0) + 1
                except ValueError:
                    target = 1
                set_native_value(field, str(target))
                page.wait_for_timeout(900)
                if aside.inner_text(timeout=15000) != panel_before:
                    return {"ok": True, "control": f"inspector:{label}",
                            "before": current, "after": str(target)}
        except Exception:  # noqa: BLE001
            pass
    return {"ok": False, "slider_count": sliders.count(), "number_count": numbers.count()}


PANEL_NUMBERS_JS = """() => Array.from(document.querySelectorAll('[data-frame-panel]'))
    .filter(panel => panel.getClientRects().length)
    .map(panel => ({
        cells: Array.from(panel.querySelectorAll('tbody tr'), row =>
            Array.from(row.querySelectorAll('td'), cell => cell.getAttribute('title'))),
        series: Array.from(panel.querySelectorAll('polyline[points]'), line => line.getAttribute('points')),
        axis: Array.from(panel.querySelectorAll('svg > text'), tick => tick.textContent)
    }))"""


def probe_panel_numbers(page: Page) -> dict[str, Any]:
    initial = page.evaluate(PANEL_NUMBERS_JS)
    if len(initial) < 2:
        return {"available": False}
    checks = []
    sliders = page.locator('[data-instrument-stage] input[type=range]:visible:not([disabled])')
    for slider in sliders.all():
        initial = page.evaluate(PANEL_NUMBERS_JS)
        current = slider.input_value()
        minimum, maximum = slider.get_attribute("min"), slider.get_attribute("max")
        target = maximum if current != maximum else minimum
        if target is None or current == target:
            continue
        slider.fill(target)
        changed = False
        try:
            page.wait_for_function(
                "(previous) => { const values = (" + PANEL_NUMBERS_JS + ")(); "
                "return values.length >= 2 && JSON.stringify(values) !== JSON.stringify(previous); }",
                arg=initial, timeout=2500,
            )
            changed = True
        except PlaywrightTimeout:
            pass
        checks.append({"label": slider.get_attribute("aria-label"), "from": current, "to": slider.input_value(),
                       "numeric_change": changed})
        slider.fill(current)
    return {"available": True, "checks": checks, "ok": bool(checks) and all(check["numeric_change"] for check in checks)}


def browser_check_work(page: Page, base: str, work_id: str, *, panorama_started: float | None = None) -> dict[str, Any]:
    monitor = Monitor(page)
    page.goto(f"{base}/canvas?work={work_id}", wait_until="domcontentloaded", timeout=90000)
    mode = wait_canvas(page)
    text = page.locator("body").inner_text(timeout=20000)
    anomalies = sorted(set(ANOMALY_RE.findall(text)))
    nodes = page.locator("[data-node]").count()
    comparison: dict[str, Any] = {}
    if panorama_started is not None:
        stage = page.locator("[data-instrument-stage]")
        instrument = page.get_by_role("button", name="交互仪器态", exact=True)
        if not stage.count() and instrument.count():
            instrument.click()
        if stage.count():
            stage.first.locator("table, svg[role=img], canvas").first.wait_for(state="visible", timeout=10000)
            comparison["first_visual_s"] = round(time.monotonic() - panorama_started, 2)
            comparison["panel_probe"] = probe_panel_numbers(page)
    interaction = interact(page)
    snapshot = monitor.snapshot()
    return {
        **comparison,
        "mode": mode,
        "node_count": nodes,
        "anomalies": anomalies,
        "interaction": interaction,
        "rendered": mode != "unknown" and (nodes > 0 or interaction.get("slider_count", 0) > 0),
        **snapshot,
    }


def screenshot(page: Page, name: str) -> str:
    EVIDENCE_DIR.mkdir(parents=True, exist_ok=True)
    target = EVIDENCE_DIR / f"{name}.png"
    page.screenshot(path=str(target))
    return str(target.relative_to(SCRIPT_DIR)).replace("\\", "/")


def paste_check(page: Page, base: str, template: str, tsv: str, expected_labels: list[str],
                expected_total: float, tag: str) -> dict[str, Any]:
    page.goto(f"{base}/canvas?template={template}", wait_until="domcontentloaded", timeout=90000)
    page.wait_for_timeout(3500)
    page.get_by_role("button", name=re.compile("编辑态")).click()
    page.wait_for_timeout(2000)
    node = page.locator('[data-node-type="bizTableSource"]').first
    if not node.count():
        return {"ok": False, "error": "未找到业务表格源节点"}
    node.locator('[aria-label="检查模块"]').click()
    page.wait_for_timeout(800)
    textarea = page.locator('aside[aria-label="结果与参数"] textarea').first
    if not textarea.count():
        return {"ok": False, "error": "检查器内没有表格文本域"}
    before = textarea.input_value()
    set_native_value(textarea, tsv)
    page.wait_for_timeout(1500)
    aside_text = page.locator('aside[aria-label="结果与参数"]').inner_text()
    normalized = re.sub(r"[,\s]", "", aside_text)
    ok = all(label in aside_text for label in expected_labels) and (
        str(int(expected_total)) in normalized or str(expected_total) in normalized)
    evidence = screenshot(page, f"ai_paste_{tag}")
    return {
        "ok": ok,
        "labels_present": [label for label in expected_labels if label in aside_text],
        "expected_total": expected_total,
        "total_present": str(int(expected_total)) in aside_text,
        "before_head": before[:60],
        "after_head": tsv[:60],
        "evidence": evidence,
        "error": None if ok else "表格标签或合计未更新",
    }


# ---------------------------------------------------------------------------
# 主流程
# ---------------------------------------------------------------------------



def run_panorama_trial(base: str, case: dict[str, Any], phase: str, trial: int, *, direct: bool = False) -> dict[str, Any]:
    """Use the deployed planner, browser forge validation and Apply button in a fresh guest canvas."""
    record: dict[str, Any] = {"id": case["id"], "trial": trial, "calls": [], "ok": False, "direct": direct}
    started = time.monotonic()
    with sync_playwright() as playwright:
        browser = launch_browser(playwright, direct=direct)
        page = browser.new_page(viewport={"width": 1440, "height": 900})
        page.set_default_timeout(12000)
        monitor = Monitor(page)

        def track(response: Any) -> None:
            endpoint = urlparse(response.url).path.rsplit("/", 1)[-1]
            if endpoint not in {"ai-compose", "ai-rule-block"}:
                return
            try:
                parsed = response.json()
                body = parsed if isinstance(parsed, dict) else {}
            except (ValueError, PlaywrightError):
                body = {}
            data = body.get("data") or {}
            error = body.get("error")
            if not response.ok and not error:
                error = f"HTTP {response.status}（无结构化错误）"
            entry = {"endpoint": endpoint, "http": response.status, "error": error,
                     **response_trace(response.headers, body)}
            if endpoint == "ai-compose" and response.ok and isinstance(data, dict) and data.get("add_nodes"):
                record["plan"] = {"types": [n["type"] for n in data.get("add_nodes", [])],
                                  "wires": len(data.get("wires", [])),
                                  "via": data.get("via")}
                record["compose_ok"] = True
            record["calls"].append(entry)
            # 每条路径的模型调用计数：ai-compose 计划本身 1 次，每次 ai-rule-block 铸造 1 次。
            record["model_calls"] = {
                "compose": sum(c["endpoint"] == "ai-compose" for c in record["calls"]),
                "forge": sum(c["endpoint"] == "ai-rule-block" for c in record["calls"]),
            }

        page.on("response", track)
        try:
            page.goto(f"{base}/workshop", wait_until="domcontentloaded")
            page.get_by_role("button", name="＋ 新建空白画布").first.click()
            page.get_by_role("button", name=re.compile("AI 搭实验")).click()
            dialog = page.get_by_role("dialog", name=re.compile("AI 自动搭实验"))
            dialog.get_by_role("textbox").fill(case["prompt"])
            dialog.get_by_role("button", name=re.compile("生成编排方案")).click()
            apply = dialog.get_by_role("button", name="一键应用到画布", exact=True)
            for _ in range(180):
                if apply.is_visible() and apply.is_enabled():
                    break
                if dialog.get_by_text("校验失败", exact=True).count():
                    errors = dialog.get_by_role("alert", include_hidden=True).all_text_contents()
                    raise RuntimeError("；".join(errors) or dialog.inner_text()[-1800:])
                if record["calls"] and record["calls"][-1]["endpoint"] == "ai-compose" and record["calls"][-1]["http"] >= 400:
                    raise RuntimeError(str(record["calls"][-1].get("error")))
                page.wait_for_timeout(1000)
            else:
                raise RuntimeError("等待编排或校验超时")
            save = dialog.get_by_role("checkbox", name=re.compile("同时将本次现造积木"))
            if save.count() and save.is_checked():
                save.uncheck()
            apply.click()
            dialog.wait_for(state="hidden")
            nodes = page.locator("[data-node]")
            nodes.first.wait_for(state="attached")
            page.wait_for_timeout(450)
            record["nodes"] = nodes.count()
            record["wires"] = page.locator("[data-wire]").count()
            record["applied"] = record["nodes"] == len(record["plan"]["types"]) and record["wires"] == record["plan"]["wires"]
            page.get_by_role("button", name="交互仪器态", exact=True).click()
            stage = page.locator("[data-instrument-stage]")
            stage.wait_for()
            # 分层记录：应用成功 / 首帧可绘制 / 数值联动。首帧优先于任何后续探针。
            visual = stage.locator(
                "[data-frame-panel], table tbody, svg[role=img], svg polyline, canvas").first
            try:
                visual.wait_for(state="visible", timeout=12000)
                record["first_frame_usable"] = True
                record["first_visual_s"] = round(time.monotonic() - started, 2)
            except PlaywrightTimeout:
                record["first_frame_usable"] = False
                # 记录首帧诊断：舞台文字提示、面板数量，用于判断是空帧、清洗丢字段还是渲染问题。
                stage_text = stage.inner_text(timeout=5000)[:400]
                record["first_frame_diag"] = {
                    "stage_text": stage_text,
                    "panels": stage.locator("[data-frame-panel]:visible").count(),
                    "has_status": stage.get_by_role("status").count(),
                    # 舞台明确提示"无可绘制内容"说明帧结构被识别但为空/被清洗掉，属规则输出问题；
                    # 完全无提示则更可能是舞台选帧或渲染异常。
                    "reason": "empty_frame" if re.search("只有文字|没有可绘制|还没有可用帧", stage_text)
                              else "render_or_selection",
                }
                raise
            record["panels"] = stage.locator("[data-frame-panel]:visible").count()
            # 数值读取同时覆盖复合面板（td title / polyline points）与内置积图（aria-label 权重文本）。
            numbers = """el => {
                const cells = [...el.querySelectorAll('table tbody td')]
                  .filter(n=>n.getClientRects().length)
                  .map(n=>n.getAttribute('title') ?? n.textContent).filter(Boolean);
                const named = [...el.querySelectorAll('[aria-label]')]
                  .filter(n=>n.getClientRects().length && /权重|概率|loss|熵|权重为/.test(n.getAttribute('aria-label')||''))
                  .map(n=>n.getAttribute('aria-label'));
                const lines = [...el.querySelectorAll('svg polyline[points], svg path[d], canvas')]
                  .filter(n=>n.getClientRects().length)
                  .map(n=>n.getAttribute('points') || n.getAttribute('d') || 'canvas');
                const ticks = [...el.querySelectorAll('svg text')]
                  .filter(n=>n.getClientRects().length)
                  .map(n=>n.textContent);
                return [cells.join('|'), named.join('|'), lines.join('|'), ticks.join('|')].join('||');
            }"""
            # 参数联动常在演化后段才体现在曲线上（如 TCP 的 ssthresh 只改后续帧），
            # 先把时间轴推到末帧再比较，避免在首帧误判"滑杆无变化"。
            timeline = stage.locator('input[aria-label="时间轴位置"]')
            if timeline.count():
                try:
                    timeline.first.press("End")
                    page.wait_for_timeout(450)
                except PlaywrightTimeout:
                    pass
            probes = []
            for slider in stage.locator("input[type=range]:visible:not([disabled])").all()[:8]:
                try:
                    label = slider.get_attribute("aria-label") or ""
                    if re.search("播放|帧进度|时间轴|时间进度", label):
                        continue
                    initial = stage.evaluate(numbers)
                    current = slider.input_value()
                    slider.press("End" if current != slider.get_attribute("max") else "Home")
                    page.wait_for_timeout(450)
                    changed = bool(initial and slider.input_value() != current and stage.evaluate(numbers) != initial)
                    probes.append({"label": label, "changed": changed})
                    slider.fill(current)
                    page.wait_for_timeout(200)
                except PlaywrightTimeout:
                    # 滑杆在拖拽触发重渲染后可能被替换为新的元素句柄；跳过该控件而非判整单失败。
                    probes.append({"label": slider.get_attribute("aria-label") or "", "changed": False,
                                   "error": "slider_unstable"})
                    continue
            record["probes"] = probes
            record["linkage_ok"] = bool(probes) and any(p["changed"] for p in probes)
            record["ok"] = bool(record["applied"] and record["first_frame_usable"]
                                and record["linkage_ok"] and not monitor.page_errors)
            record["first_pass"] = record["ok"] and sum(c["endpoint"] == "ai-rule-block" for c in record["calls"]) <= record["plan"]["types"].count("aiRuleBlock")
        except Exception as exc:  # noqa: BLE001
            record["error"] = str(exc)[:1800]
        finally:
            record["timeouts"] = sum("超时" in str(c.get("error")) or c["http"] in (408, 504) for c in record["calls"])
            record["elapsed_s"] = round(time.monotonic() - started, 2)
            try:
                record["evidence"] = screenshot(page, f"{phase}_{case['id'].lower()}_{trial}")
            except Exception:  # noqa: BLE001
                pass
            browser.close()
    return record


def run_panorama(base: str, cases: list[dict[str, Any]], phase: str, repeat: int, *, direct: bool = False) -> int:
    from concurrent.futures import ThreadPoolExecutor, as_completed

    def run_case(case: dict[str, Any]) -> None:
        for trial in range(1, repeat + 1):
            record = run_panorama_trial(base, case, phase, trial, direct=direct)
            records.append(record)
            log(f"{phase} {case['id']} #{trial} ok={record['ok']} applied={record.get('applied')} "
                f"panels={record.get('panels')} elapsed={record['elapsed_s']}s {record.get('error', '')[:170]}")

    records: list[dict[str, Any]] = []
    with ThreadPoolExecutor(max_workers=min(3, len(cases))) as pool:
        for future in as_completed([pool.submit(run_case, case) for case in cases]):
            future.result()
    records.sort(key=lambda record: (record["id"], record["trial"]))
    results = load_results()

    def mean(values: list[bool]) -> float | None:
        return round(sum(values) / len(values), 3) if values else None

    # 分层指标：编排成功、应用成功、首帧可用、数值联动通过，各自单独统计，便于定位失败环节。
    stages = {
        key: {"rate": mean([bool(record.get(key)) for record in records]),
              "pass": sum(bool(record.get(key)) for record in records),
              "total": len(records)}
        for key in ("compose_ok", "applied", "first_frame_usable", "linkage_ok", "ok")
    }
    successful = [record["first_visual_s"] for record in records if record.get("ok") and record.get("first_visual_s")]
    # 路径来源与模型调用：直接复用内核/内置应 0 次 compose+forge；现造或骨架会体现更多模型调用。
    vias: dict[str, int] = {}
    for record in records:
        via = (record.get("plan") or {}).get("via") or ("forged" if (record.get("model_calls") or {}).get("forge") else "model")
        vias[via] = vias.get(via, 0) + 1
    model_calls = {
        key: round(median([r.get("model_calls", {}).get(key, 0) for r in records]), 2) if records else 0
        for key in ("compose", "forge")
    }
    results.setdefault("panorama_runs", {})[phase] = {
        "base_url": base, "generated_at": now_iso(), "compose": records, "direct": direct,
        "stages": stages,
        "vias": vias,
        "median_model_calls": model_calls,
        "success_elapsed_median_s": median(successful) if successful else None,
        "success_elapsed_max_s": max(successful) if successful else None,
    }
    save_results(results)
    print(f"{phase}: ok {sum(record['ok'] for record in records)}/{len(records)} "
          f"stages={ {key: value['rate'] for key, value in stages.items()} }", flush=True)
    return 0




def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--base-url")
    parser.add_argument("--compose-repeat", type=int, choices=range(1, 6), default=1)
    parser.add_argument("--panorama-run", choices=["baseline", "upgrade"], help="独立记录全景评测，需显式提供测试环境")
    parser.add_argument("--skip-browser", action="store_true")
    parser.add_argument("--direct", action="store_true", help="本次评测的 HTTP 和浏览器连接不使用系统代理")
    parser.add_argument("--only", default="", help="仅跑指定用例 ID，逗号分隔（调试用）")
    args = parser.parse_args()
    only = {item.strip() for item in args.only.split(",") if item.strip()}
    panorama_cases = {case_id for case_id in only if case_id.startswith("CMP-PAN-")}
    if (args.panorama_run or panorama_cases) and not args.base_url:
        parser.error("全景评测需要明确的 --base-url 测试环境")
    if args.panorama_run and (not panorama_cases or panorama_cases != only or args.skip_browser):
        parser.error("--panorama-run 需要通过 --only 选择全景用例，并启用浏览器")
    base = (args.base_url or "http://113.44.129.92:8080").rstrip("/")
    problems = json.loads(PROBLEMS_PATH.read_text(encoding="utf-8"))
    if args.panorama_run:
        cases = [case for case in problems['ai_compose_prompts'] if case['id'] in only]
        if {case['id'] for case in cases} != only:
            parser.error('选中的全景用例不存在')
        return run_panorama(base, cases, args.panorama_run, args.compose_repeat, direct=args.direct)
    cloud = Cloud(base, direct=args.direct)
    WORK_DIR.mkdir(exist_ok=True)
    created_works: list[tuple[str, str]] = []

    compose_records: list[dict[str, Any]] = []
    rule_records: list[dict[str, Any]] = []
    fuse_records: list[dict[str, Any]] = []
    ink_records: list[dict[str, Any]] = []
    paste_records: list[dict[str, Any]] = []
    forged_cache: dict[str, dict[str, Any]] = {}

    def flush_stage() -> None:
        current = load_results()
        current["stage3_ai_canvas"] = {
            "base_url": base,
            "direct": args.direct,
            "generated_at": now_iso(),
            "sessions": cloud.sessions,
            "ai_calls": cloud.ai_calls,
            "ai_call_count": len(cloud.ai_calls),
            "compose": compose_records,
            "rule_blocks": rule_records,
            "fuse": fuse_records,
            "ink": ink_records,
            "paste": paste_records,
            "cleanup": [],
        }
        if args.panorama_run:
            progress = current.pop("stage3_ai_canvas")
            current = load_results()
            current.setdefault("panorama_runs", {})[args.panorama_run] = progress
        save_results(current)

    for prompt_case in problems["ai_compose_prompts"] * args.compose_repeat:
        case_id = prompt_case["id"]
        if (only and case_id not in only) or (not only and case_id.startswith("CMP-PAN-")):
            continue
        started = time.monotonic()
        call_offset = len(cloud.ai_calls)
        if args.panorama_run:
            cloud.new_session()
        compose_payload = {
            "prompt": prompt_case["prompt"],
            "mode": "compose",
            "catalog": COMPOSE_CATALOG,
            "allow_forge": True,
        }
        response = None
        elapsed = 0.0
        attempts: list[dict[str, Any]] = []
        for attempt in range(2):
            response, elapsed = cloud.ai_call("/api/v1/workshop/ai-compose", compose_payload)
            attempts.append({"attempt": attempt + 1, "http": response.status_code, "elapsed_s": elapsed})
            if response.status_code == 200:
                break
            time.sleep(1.5)
        record: dict[str, Any] = {
            "id": case_id, "discipline": prompt_case["discipline"], "prompt": prompt_case["prompt"],
            "http": response.status_code, "elapsed_s": elapsed, "attempts": attempts,
            "trial": 1 + sum(item["id"] == case_id for item in compose_records),
        }
        if response.status_code != 200:
            record["error"] = cloud.ai_calls[-1]["error"]
            record["ai_requests"] = len(cloud.ai_calls) - call_offset
            record["timeouts"] = sum(call["http"] in (408, 504) or "超时" in (call.get("error") or "")
                                     for call in cloud.ai_calls[call_offset:])
            compose_records.append(record)
            continue
        plan = response.json()["data"]
        record["plan"] = {
            "title": plan.get("title"), "summary": plan.get("summary"),
            "add_node_count": len(plan.get("add_nodes") or []),
            "wire_count": len(plan.get("wires") or []),
            "types": [node.get("type") for node in plan.get("add_nodes") or []],
        }
        refs = {str(node.get("ref")) for node in plan.get("add_nodes") or []}
        record["topology_ok"] = bool(
            plan.get("add_nodes")
            and all(str(wire.get("from")) in refs and str(wire.get("to")) in refs
                    for wire in plan.get("wires") or [])
        )
        forged: dict[str, dict[str, Any]] = {}
        forge_records: list[dict[str, Any]] = []
        rule_nodes = [node for node in plan.get("add_nodes") or [] if node.get("type") == "aiRuleBlock"]
        for node in rule_nodes:
            spec = node.get("rule_spec") or {}
            ref = str(node.get("ref"))
            prompt = f"{spec.get('title') or node.get('label') or 'AI 积木'}：{spec.get('prompt') or ''}"
            if spec.get("summary"):
                prompt += f"。 {spec['summary']}"
            port_contract = {key: spec[key] for key in ("inputs", "outputs", "preferredView", "controls_hint") if key in spec}
            incoming = [wire for wire in plan.get("wires") or [] if str(wire.get("to")) == ref]
            hints = [
                f"输入 {wire.get('toPort')} 来自 {wire.get('from')}.{wire.get('fromPort')}"
                for wire in incoming[:6]
            ]
            last_error = ""
            payload = None
            forge_attempts = []
            for attempt in range(3 if args.panorama_run else 2):
                request_payload = {"prompt": prompt, "port_contract": port_contract, "upstream_hints": hints,
                                   "retry_attempt": attempt}
                if last_error:
                    request_payload["last_error"] = last_error
                forge_response, forge_elapsed = cloud.ai_call("/api/v1/workshop/ai-rule-block", request_payload)
                attempt_record = {"attempt": attempt + 1, "http": forge_response.status_code, "elapsed_s": forge_elapsed}
                forge_attempts.append(attempt_record)
                if forge_response.status_code == 200:
                    payload = forge_response.json()["data"]
                    ok, reason = payload_ok(payload)
                    if ok:
                        break
                    last_error = reason
                    payload = None
                else:
                    last_error = cloud.ai_calls[-1]["error"]
                if attempt == 0:
                    time.sleep(1.5)
            forge_records.append({"ref": ref, "attempts": forge_attempts, "ok": payload is not None,
                                  "error": last_error if payload is None else None})
            if payload is not None:
                forged[ref] = payload
                forged_cache[f"{case_id}:{ref}"] = payload
        record["forge"] = forge_records
        record["forged_count"] = len(forged)
        record["ai_requests"] = len(cloud.ai_calls) - call_offset
        record["timeouts"] = sum(call["http"] in (408, 504) or "超时" in (call.get("error") or "")
                                 for call in cloud.ai_calls[call_offset:])
        missing_rules = {str(node["ref"]) for node in rule_nodes} - forged.keys()
        if missing_rules:
            record.update(ok=False, error=f"缺少可用计算核心：{', '.join(sorted(missing_rules))}",
                          total_elapsed_s=round(time.monotonic() - started, 2))
            compose_records.append(record)
            log(f"{case_id} 编排失败：{record['error']}")
            continue
        doc = build_compose_doc(plan, forged)
        record["doc"] = {
            "nodes": len(doc["nodes"]), "wires": len(doc["wires"]),
            "types": [node["type"] for node in doc["nodes"]],
        }
        if doc["nodes"]:
            create = cloud.post("/api/v1/works", {"title": doc["title"], "document": doc}, timeout=60)
            record["save_http"] = create.status_code
            if create.status_code == 201:
                work_id = create.json()["data"]["work_id"]
                record["work_id"] = work_id
                created_works.append((cloud.session_id, work_id))
                if not args.skip_browser:
                    with sync_playwright() as playwright:
                        browser = launch_browser(playwright, direct=args.direct)
                        context = open_browser_context(browser, base, cloud.session_id)
                        page = context.new_page()
                        try:
                            browser_result = browser_check_work(page, base, work_id, panorama_started=started if args.panorama_run else None)
                            record["browser"] = browser_result
                            if case_id in {"CMP-03", "CMP-05", "CMP-06"}:
                                record["evidence"] = screenshot(page, f"ai_compose_{case_id.lower()}")
                            if args.panorama_run:
                                tag = f"{args.panorama_run}_{case_id.lower()}_{record['trial']}"
                                record["evidence"] = screenshot(page, tag)
                        except Exception as exc:
                            record["browser_error"] = str(exc)[:500]
                        finally:
                            browser.close()
            else:
                record["save_error"] = create.text[:500]
        record["ok"] = bool(
            record.get("topology_ok")
            and record.get("doc", {}).get("nodes")
            and record.get("browser", {}).get("rendered")
            and not record.get("browser", {}).get("console_errors")
            and not record.get("browser", {}).get("page_errors")
            and not record.get("browser", {}).get("server_errors")
            and not record.get("browser", {}).get("anomalies")
            and record.get("browser", {}).get("interaction", {}).get("ok")
            and (not args.panorama_run or (
                len(doc["wires"]) == len(plan.get("wires") or [])
                and len(doc["nodes"]) == len(plan.get("add_nodes") or [])
                and record.get("browser", {}).get("panel_probe", {}).get("ok", True)
            ))
        )
        record["first_pass"] = bool(record["ok"] and len(attempts) == 1
                                    and all(len(item["attempts"]) == 1 for item in forge_records))
        record["total_elapsed_s"] = round(time.monotonic() - started, 2)
        compose_records.append(record)
        log(f"{case_id} 编排：nodes={record['doc']['nodes']} wires={record['doc']['wires']} "
            f"browser={'✓' if record.get('ok') else '✗'}")
    flush_stage()

    # ------------------------------------------------------------------
    # RULE-01 ~ RULE-04：造方块 + Node 沙箱数值验算
    # ------------------------------------------------------------------
    for case in problems["ai_rule_block_problems"]:
        case_id = case["id"]
        if only and case_id not in only:
            continue
        response = None
        elapsed = 0.0
        attempts: list[dict[str, Any]] = []
        last_error = ""
        for attempt in range(2):
            payload = {"prompt": case["prompt"]}
            if last_error:
                payload["last_error"] = (
                    last_error + "；请避免使用 top/parent/self/window/document/globalThis 等保留名作为变量名，"
                    "改用 peak/heapHead/ufParent/predecessor 等安全名称"
                )
            response, elapsed = cloud.ai_call("/api/v1/workshop/ai-rule-block", payload)
            attempts.append({"attempt": attempt + 1, "http": response.status_code, "elapsed_s": elapsed})
            if response.status_code == 200:
                break
            last_error = response.text[:500]
            time.sleep(1.5)
        record: dict[str, Any] = {"id": case_id, "http": response.status_code, "elapsed_s": elapsed,
                                  "attempts": attempts}
        if response.status_code != 200:
            record["error"] = response.text[:500]
            rule_records.append(record)
            continue
        payload = response.json()["data"]
        ok, reason = payload_ok(payload)
        record["payload_ok"] = ok
        record["payload_error"] = reason
        if not ok:
            rule_records.append(record)
            continue
        defaults = {control["key"]: float(control.get("value") or 0) for control in payload["controls"]}
        points: list[dict[str, Any]] = []
        max_error = 0.0
        for case_point in case["test_cases"]:
            execution = run_rule(payload["code"], defaults, case_point["inputs"])
            point: dict[str, Any] = {"inputs": case_point["inputs"], "expected": case_point["expected"],
                                     "execution_ok": execution.get("ok")}
            if execution.get("ok"):
                output = execution["output"]
                values: dict[str, Any] = {}
                point_ok = True
                for index, (key, expected) in enumerate(case_point["expected"].items()):
                    actual, path = find_output(output, key, allow_value=index == 0)
                    error = abs(actual - expected) if actual is not None else None
                    tolerance = case.get("tolerance", 1e-3)
                    item_ok = error is not None and error <= tolerance
                    point_ok = point_ok and item_ok
                    if error is not None:
                        max_error = max(max_error, error)
                    values[key] = {"actual": actual, "path": path, "error": error, "ok": item_ok}
                point["values"] = values
                point["ok"] = point_ok
            else:
                point["error"] = execution.get("error")
                point["ok"] = False
            points.append(point)
        record["points"] = points
        record["passed"] = sum(1 for point in points if point.get("ok"))
        record["total"] = len(points)
        record["max_abs_error"] = max_error
        record["ok"] = record["passed"] == record["total"]
        rule_records.append(record)
        log(f"{case_id} 造方块：{record['passed']}/{record['total']} 验算点，最大误差 {max_error:.3g}")
    flush_stage()

    # ------------------------------------------------------------------
    # FUSE-01/02：语义融合 + 摘要 + 等价性
    # ------------------------------------------------------------------
    for case in problems["ai_rule_fuse_cases"]:
        case_id = case["id"]
        if only and case_id not in only:
            continue
        record: dict[str, Any] = {"id": case_id}
        fuse_attempts: list[dict[str, Any]] = []
        fuse_error = ""

        def evaluate_fused(payload: dict[str, Any]) -> tuple[list[dict[str, Any]], list[list[str]]]:
            defaults = {control["key"]: float(control.get("value") or 0)
                        for control in payload.get("controls") or []}
            points: list[dict[str, Any]] = []
            numeric_paths: list[list[str]] = []
            for point_case in case["equivalence_cases"]:
                execution = run_rule(payload["code"], defaults, point_case["inputs"])
                point: dict[str, Any] = {"inputs": point_case["inputs"], "expected": point_case["expected"],
                                         "execution_ok": execution.get("ok")}
                if execution.get("ok"):
                    numeric_paths.append([path for path, _ in numeric_leaves(execution["output"])][:80])
                    output = execution["output"] if isinstance(execution["output"], dict) else {}
                    data = output.get("data") if isinstance(output.get("data"), dict) else {}
                    declared = data.get("outputs") if isinstance(data.get("outputs"), dict) else {}
                    values = {}
                    point_ok = True
                    contract_ok = True
                    for index, (key, expected) in enumerate(point_case["expected"].items()):
                        actual, path = find_output(execution["output"], key, allow_value=index == 0)
                        error = abs(actual - expected) if actual is not None else None
                        contract_ok = contract_ok and isinstance(declared.get(key), (int, float))
                        item_ok = error is not None and error < 1e-4
                        point_ok = point_ok and item_ok
                        values[key] = {"actual": actual, "path": path, "error": error, "ok": item_ok,
                                       "declared": key in declared}
                    point["values"] = values
                    point["contract_ok"] = contract_ok
                    point["ok"] = point_ok and contract_ok
                else:
                    point["error"] = execution.get("error")
                    point["ok"] = False
                points.append(point)
            return points, numeric_paths

        for attempt in range(2):
            fuse_payload = {
                "user_prompt": case["user_prompt"],
                "nodes_summary": case["nodes_summary"],
                "wires_summary": case["wires_summary"],
                "external_ports": case["external_ports"],
            }
            if fuse_error:
                fuse_payload["last_error"] = fuse_error + (
                    "；标量输入必须通过 inputs[portId].v 读取，不能直接使用 inputs[portId]；"
                    "必须返回 { data: { value: 首个标量, outputs: { portId: 数值 } }, frames: [...] }，"
                    "声明输出要写入 data.outputs[portId]")
            fuse_response, fuse_elapsed = cloud.ai_call("/api/v1/workshop/ai-rule-fuse", fuse_payload)
            fuse_attempts.append({"attempt": attempt + 1, "http": fuse_response.status_code,
                                  "elapsed_s": fuse_elapsed})
            record["fuse_http"] = fuse_response.status_code
            record["fuse_elapsed_s"] = fuse_elapsed
            if fuse_response.status_code != 200:
                fuse_error = fuse_response.text[:500]
                time.sleep(1.5)
                continue
            payload = fuse_response.json()["data"]
            ok, reason = payload_ok(payload, require_controls=False, require_presets=False)
            record["payload_ok"] = ok
            record["payload_error"] = reason
            record["payload"] = payload
            if not ok:
                fuse_error = reason
                time.sleep(1.5)
                continue
            points, numeric_paths = evaluate_fused(payload)
            record["equivalence"] = points
            record["numeric_paths"] = numeric_paths
            record["passed"] = sum(1 for point in points if point.get("ok"))
            record["total"] = len(points)
            if record["total"] and record["passed"] == record["total"]:
                break
            fuse_error = "上一次融合结果数学不等价或缺少声明的输出端口"
            time.sleep(1.5)
        record["fuse_attempts"] = fuse_attempts
        summary_response, summary_elapsed = cloud.ai_call("/api/v1/workshop/summarize-composite", {
            "nodes_summary": case["nodes_summary"],
            "wires_summary": case["wires_summary"],
            "ports_summary": case["external_ports"].get("inputs", []) + case["external_ports"].get("outputs", []),
        })
        record["summary_http"] = summary_response.status_code
        record["summary_elapsed_s"] = summary_elapsed
        if summary_response.status_code == 200:
            record["summary"] = summary_response.json()["data"]
        record["ok"] = bool(
            record.get("payload_ok")
            and record.get("total")
            and record.get("passed") == record.get("total")
            and record.get("summary_http") == 200
        )
        fuse_records.append(record)
        log(f"{case_id} 融合：{record.get('passed')}/{record.get('total')} 等价点，摘要 HTTP {record.get('summary_http')}")
    flush_stage()

    # ------------------------------------------------------------------
    # ink-to-node：3 组手写笔画
    # ------------------------------------------------------------------
    def line(x1: float, y1: float, x2: float, y2: float, count: int = 30) -> list[list[float]]:
        return [[x1 + (x2 - x1) * index / count, y1 + (y2 - y1) * index / count] for index in range(count + 1)]

    def bezier(p0: tuple[float, float], p1: tuple[float, float], p2: tuple[float, float],
               p3: tuple[float, float], count: int = 40) -> list[list[float]]:
        points = []
        for index in range(count + 1):
            t = index / count
            u = 1 - t
            points.append([
                u ** 3 * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t ** 3 * p3[0],
                u ** 3 * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t ** 3 * p3[1],
            ])
        return points

    def glyph_two(x: float = 0, y: float = 0, scale: float = 1) -> list[list[list[float]]]:
        return [
            bezier((25 * scale + x, 25 * scale + y), (95 * scale + x, 25 * scale + y),
                   (95 * scale + x, 55 * scale + y), (50 * scale + x, 80 * scale + y))
            + line(50 * scale + x, 80 * scale + y, 20 * scale + x, 110 * scale + y)[1:],
            line(20 * scale + x, 110 * scale + y, 105 * scale + x, 110 * scale + y),
        ]

    def glyph_plus(x: float = 0, y: float = 0, scale: float = 1) -> list[list[list[float]]]:
        return [line(45 * scale + x, 35 * scale + y, 45 * scale + x, 95 * scale + y),
                line(15 * scale + x, 65 * scale + y, 75 * scale + x, 65 * scale + y)]

    def glyph_x(x: float = 0, y: float = 0, scale: float = 1) -> list[list[list[float]]]:
        return [line(15 * scale + x, 25 * scale + y, 75 * scale + x, 105 * scale + y),
                line(75 * scale + x, 25 * scale + y, 15 * scale + x, 105 * scale + y)]

    def glyph_one(x: float = 0, y: float = 0, scale: float = 1) -> list[list[list[float]]]:
        return [line(30 * scale + x, 25 * scale + y, 45 * scale + x, 20 * scale + y)
                + line(45 * scale + x, 20 * scale + y, 45 * scale + x, 105 * scale + y)[1:],
                line(25 * scale + x, 105 * scale + y, 70 * scale + x, 105 * scale + y)]

    ink_cases = [
        {"name": "numeric-2+3", "expression": "2+3",
         "strokes": glyph_two() + glyph_plus(115, 0) + glyph_two(200, 0, 0.85)},
        {"name": "linear-x+1", "expression": "x+1",
         "strokes": glyph_x() + glyph_plus(90, 0) + glyph_one(170, 0)},
        {"name": "linear-x+2", "expression": "x+2",
         "strokes": glyph_x() + glyph_plus(90, 0) + glyph_two(170, 0)},
    ]
    ink_records: list[dict[str, Any]] = []
    for ink_case in ink_cases:
        if only and "INK" not in only:
            continue
        response = cloud.post("/api/v1/workshop/ink-to-node", {
            "strokes": [{"points": stroke, "width": 2.4} for stroke in ink_case["strokes"]],
        }, timeout=120)
        record = {"name": ink_case["name"], "http": response.status_code, "strokes": len(ink_case["strokes"])}
        if response.status_code == 200:
            data = response.json()["data"]
            record.update({
                "supported": bool(data.get("supported")),
                "latex": data.get("latex"),
                "node_type": data.get("node_type"),
                "reason": data.get("reason"),
                "recognition_method": data.get("recognition_method"),
            })
        else:
            record["error"] = response.text[:400]
        record["ok"] = bool(record.get("http") == 200 and record.get("supported")
                            and record.get("latex") and record.get("node_type") in
                            {"matrixSource", "functionSource", "latexNote"})
        ink_records.append(record)
        log(f"墨迹 {ink_case['name']}：supported={record.get('supported')} latex={record.get('latex')}")
    flush_stage()

    # ------------------------------------------------------------------
    # 商业表格 TSV 粘贴（浏览器）
    # ------------------------------------------------------------------
    paste_records: list[dict[str, Any]] = []
    if not args.skip_browser:
        with sync_playwright() as playwright:
            browser = launch_browser(playwright, direct=args.direct)
            context = open_browser_context(browser, base, cloud.session_id)
            page = context.new_page()
            try:
                for table in problems["business_paste_tables"]:
                    if only and table["id"] not in only:
                        continue
                    tag = table["id"].lower()
                    tsv = table["tsv"]
                    rows = [line.split("\t") for line in tsv.splitlines() if line.strip()]
                    labels = [row[0] for row in rows[1:]]
                    total = sum(float(row[1]) for row in rows[1:])
                    record = {"id": table["id"], "title": table["title"], "labels": labels, "expected_total": total}
                    try:
                        record.update(paste_check(page, base, "biz02-investment-npv", tsv, labels, total, tag))
                    except Exception as exc:  # noqa: BLE001
                        record.update({"ok": False, "error": f"{type(exc).__name__}: {exc}"})
                    paste_records.append(record)
                    log(f"粘贴 {table['id']}：{'✓' if record.get('ok') else '✗'}")
            finally:
                browser.close()

    # 清理本阶段创建的作品（作品可能分布在多个轮换会话中）
    cleaned = []
    cleanup_clients: dict[str, requests.Session] = {}
    for session_id, work_id in created_works:
        try:
            http = cleanup_clients.get(session_id)
            if http is None:
                http = requests.Session()
                http.trust_env = not args.direct
                http.cookies.set("xiangsheng_session", session_id)
                current = http.get(f"{base}/api/v1/sessions/current", timeout=30)
                current.raise_for_status()
                csrf = current.json()["data"]["csrf_token"]
                cleanup_clients[session_id] = http
                setattr(http, "_csrf", csrf)
            response = http.delete(
                f"{base}/api/v1/works/{work_id}",
                headers={"X-CSRF-Token": getattr(http, "_csrf"), "Origin": base},
                timeout=60,
            )
            cleaned.append({"work_id": work_id, "session_id": session_id, "http": response.status_code})
        except requests.RequestException as exc:
            cleaned.append({"work_id": work_id, "session_id": session_id, "error": str(exc)})

    summary = {
        "base_url": base,
        "direct": args.direct,
        "generated_at": now_iso(),
        "sessions": cloud.sessions,
        "ai_calls": cloud.ai_calls,
        "ai_call_count": len(cloud.ai_calls),
        "compose": compose_records,
        "rule_blocks": rule_records,
        "fuse": fuse_records,
        "ink": ink_records,
        "paste": paste_records,
        "cleanup": cleaned,
    }
    results = load_results()
    if args.panorama_run:
        totals = {}
        for case_id in sorted({record["id"] for record in compose_records}):
            trials = [record for record in compose_records if record["id"] == case_id]
            successful_times = [record["browser"].get("first_visual_s", record["total_elapsed_s"])
                                for record in trials if record.get("ok")]
            totals[case_id] = {
                "trials": len(trials),
                "first_pass_rate": sum(bool(record.get("first_pass")) for record in trials) / len(trials),
                "success_rate": len(successful_times) / len(trials),
                "ai_requests": sum(record.get("ai_requests", 0) for record in trials),
                "timeouts": sum(record.get("timeouts", 0) for record in trials),
                "success_elapsed_median_s": median(successful_times) if successful_times else None,
                "success_elapsed_max_s": max(successful_times, default=None),
            }
        results.setdefault("panorama_runs", {})[args.panorama_run] = {**summary, "totals": totals}
    else:
        results["stage3_ai_canvas"] = summary
    save_results(results)
    LOG_PATH.write_text("\n".join(LOG_LINES), encoding="utf-8")
    log(f"阶段三完成：compose {sum(1 for item in compose_records if item.get('ok'))}/{len(compose_records)}，"
        f"rule-block 点 {sum(item.get('passed', 0) for item in rule_records)}/"
        f"{sum(item.get('total', 0) for item in rule_records)}，"
        f"fuse {sum(1 for item in fuse_records if item.get('ok'))}/{len(fuse_records)}，"
        f"ink {sum(1 for item in ink_records if item.get('ok'))}/{len(ink_records)}，"
        f"paste {sum(1 for item in paste_records if item.get('ok'))}/{len(paste_records)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
