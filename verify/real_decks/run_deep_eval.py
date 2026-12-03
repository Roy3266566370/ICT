#!/usr/bin/env python3
"""阶段二：核心 10 份样本的 AI 实验生成、真内核数值复核、边界降级与本页问答。

依赖阶段一产出的 ``eval_results.json`` / ``.eval_state.json``（同云环境、同会话）。
所有实验生成与问答均直接调用云端 ``http://113.44.129.92:8080``。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import re
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from requests import RequestException

SCRIPT_DIR = Path(__file__).resolve().parent
STATE_PATH = SCRIPT_DIR / ".eval_state.json"
RESULT_PATH = SCRIPT_DIR / "eval_results.json"
WORK_DIR = SCRIPT_DIR / ".work"

CORE_DECKS = ["S01", "S02", "S03", "S05", "S06", "S09", "S15", "S19", "B01", "B03"]
QA_TARGETS = {
    "S01": (7, "请用中文解释本页如何从 det(A−λI) 求出矩阵 A 的两个特征值，并给出这两个值。",
            "zh", (("特征值",), ("行列式", "det"), ("1",), ("6",))),
    "S03": (4, "请用中文解释本页欧拉折线法如何用当前点的斜率和步长得到下一个近似值。",
            "zh", (("欧拉", "Euler"), ("步长",), ("斜率", "导数"))),
    "S05": (2, "Answer in English. What is the Fourier transform of the Dirac impulse on this slide, and why is the result independent of frequency?",
            "en", (("impulse", "delta"), ("1", "unity", "one"), ("frequency", "spectrum"))),
    "S15": (7, "请用中文说明本页时序锁收到 00、01、11 时的状态序列，以及什么条件下 Z=1。",
            "zh", (("状态",), ("00",), ("01",), ("11",), ("开锁", "Z=1", "Z = 1"))),
    "B01": (10, "Answer in English. According to this slide's profitability charts, how did changes in labor costs and average fares offset the benefit of low fuel prices?",
            "en", (("labor", "labour", "pay"), ("fare",), ("fuel",))),
}
BOUNDARY_TARGETS = [("S16", 1), ("B05", 1), ("S09", None)]  # None = 自动挑纯文字/纯图示页

LOG_LINES: list[str] = []


def log(message: str) -> None:
    stamp = datetime.now().strftime("%H:%M:%S")
    line = f"{stamp} {message}"
    print(line, flush=True)
    LOG_LINES.append(line)


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def load_json(path: Path) -> dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8"))


def save_results(results: dict[str, Any]) -> None:
    RESULT_PATH.write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")


class Cloud:
    def __init__(self, base_url: str, session: dict[str, Any]) -> None:
        import requests

        self.requests = requests
        self.base_url = base_url.rstrip("/")
        self.session = requests.Session()
        self.session.headers.update({"User-Agent": "wanxiang-real-deck-deep-eval/1.0"})
        self.session.cookies.set(session.get("cookie_name", "xiangsheng_session"), session["cookie_value"])
        self.session.headers["X-CSRF-Token"] = session["csrf_token"]

    def get(self, path: str, **kwargs: Any) -> Any:
        return self.session.get(f"{self.base_url}{path}", timeout=kwargs.pop("timeout", (20, 120)), **kwargs)

    def post(self, path: str, payload: Any | None = None, timeout: Any = (20, 170)) -> Any:
        return self.session.post(f"{self.base_url}{path}", json=payload if payload is not None else {}, timeout=timeout)


def error_message(response: Any) -> str:
    try:
        payload = response.json()
    except ValueError:
        return f"HTTP {response.status_code}: {response.text[:200]}"
    error = payload.get("error") if isinstance(payload, dict) else None
    if isinstance(error, dict):
        return f"{response.status_code} {error.get('code')}: {error.get('message')}"
    return f"HTTP {response.status_code}"


def post_with_retry(client: Cloud, path: str, payload: Any | None = None, *, attempts: int = 4) -> tuple[Any, float]:
    started = time.monotonic()
    last = None
    for attempt in range(1, attempts + 1):
        response = client.post(path, payload, timeout=(20, 170))
        last = response
        if response.status_code not in (429, 502, 503, 504):
            return response, round(time.monotonic() - started, 3)
        if attempt == attempts:
            break
        wait = 45
        try:
            data = response.json().get("data") or {}
            wait = int(data.get("retry_after_seconds") or wait)
        except ValueError:
            pass
        log(f"    {path} 返回 {response.status_code}，{wait}s 后重试（{attempt}/{attempts}）")
        time.sleep(min(max(wait, 15), 120))
    return last, round(time.monotonic() - started, 3)


def choose_pages(document: dict[str, Any], texts: dict[int, str], recommendations: list[dict[str, Any]]) -> list[int]:
    """优先选择内容密度高、含公式/图表的核心页，排除封面与结束页。"""

    recommended = {int(item.get("page_no") or 0) for item in recommendations}
    pages = document.get("pages") or []
    last_no = int(pages[-1]["page_no"]) if pages else None
    formula_signals = ("det(", "λ", "∫", "∑", "lim", "f(x)", "= ", "\\frac", "特征方程")
    scored: list[tuple[float, int]] = []
    for page in pages:
        page_no = int(page["page_no"])
        text = texts.get(page_no, "")
        lowered = text.lower()
        nodes = visible_nodes(page)
        has_data = any(node.get("type") in {"chart", "table"} for node in nodes)
        has_figure = any(node.get("type") in {"image", "vector"} for node in nodes)
        closing = page_no == last_no and any(word in lowered for word in ("谢谢", "thank you", "thanks", "致谢"))
        if page_no == 1 or closing:
            continue
        score = float(len(text))
        score += 400 if has_data else 0
        score += 80 if has_figure else 0
        score += 150 if any(signal.lower() in lowered for signal in formula_signals) else 0
        # 推荐页只作记录：已缓存/封面页往往内容稀薄，不能因推荐而挤掉公式密集页。
        score += 20 if page_no in recommended else 0
        scored.append((score, page_no))
    scored.sort(key=lambda item: (-item[0], item[1]))
    result: list[int] = []
    for _, page_no in scored:
        if page_no not in result:
            result.append(page_no)
        if len(result) >= 3:
            break
    if not result:
        result = [int(pages[0]["page_no"])] if pages else [1]
    return result


def page_texts(document: dict[str, Any]) -> dict[int, str]:
    texts: dict[int, str] = {}
    for page in document.get("pages") or []:
        chunks = []
        for node in page.get("nodes") or []:
            if node.get("deleted") or node.get("hidden"):
                continue
            text = str(node.get("text") or "").strip()
            if text:
                chunks.append(text)
        texts[int(page["page_no"])] = "\n".join(chunks)
    return texts


def visible_nodes(page: dict[str, Any]) -> list[dict[str, Any]]:
    return [node for node in page.get("nodes") or [] if not node.get("deleted") and not node.get("hidden")]


# ---------------------------------------------------------------------------
# 实验数学复核
# ---------------------------------------------------------------------------

ALLOWED_FUNCTIONS = {
    "sqrt": math.sqrt,
    "exp": math.exp,
    "log": math.log,
    "ln": math.log,
    "log10": math.log10,
    "sin": math.sin,
    "cos": math.cos,
    "tan": math.tan,
    "asin": math.asin,
    "acos": math.acos,
    "atan": math.atan,
    "abs": abs,
    "min": min,
    "max": max,
    "pow": pow,
    "floor": math.floor,
    "ceil": math.ceil,
}
CONSTANTS = {"pi": math.pi, "e": math.e}
FORMULA_TOKEN_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[+\-*/^().,]")


def evaluate_formula(formula: str, values: dict[str, float]) -> tuple[float | None, str | None]:
    if not isinstance(formula, str) or not formula.strip():
        return None, "空公式"
    tokens = FORMULA_TOKEN_RE.findall(formula)
    if "".join(tokens) != re.sub(r"\s+", "", formula):
        return None, f"含不支持字符：{formula[:80]}"
    for token in tokens:
        if token in ALLOWED_FUNCTIONS or token in CONSTANTS or token in values or token.isdigit():
            continue
        if re.fullmatch(r"\d+(?:\.\d+)?(?:[eE][+-]?\d+)?", token):
            continue
        if token in {"+", "-", "*", "/", "^", "(", ")", "."}:
            continue
        return None, f"未知标识符 {token}"
    expression = formula.replace("^", "**")
    environment: dict[str, Any] = {"__builtins__": {}, **ALLOWED_FUNCTIONS, **CONSTANTS, **values}
    try:
        value = eval(expression, environment, {})  # noqa: S307 - 本地评测脚本，已做词法白名单
        value = float(value)
    except Exception as exc:  # noqa: BLE001
        return None, f"{type(exc).__name__}: {exc}"
    if not math.isfinite(value):
        return None, "非有限值"
    return value, None


LAB_RUNNER = """
const fs = require('node:fs');
const vm = require('node:vm');
const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
const context = vm.createContext(
  { inputJson: JSON.stringify(payload.input) },
  { codeGeneration: { strings: false, wasm: false } }
);
vm.runInContext(payload.program, context, {timeout: 3000, filename: 'lab.js'});
const output = vm.runInContext('JSON.stringify(render(JSON.parse(inputJson)))', context, {timeout: 3000});
process.stdout.write(output);
"""


def visual_state(value: Any) -> Any:
    if isinstance(value, list):
        return [visual_state(item) for item in value
                if not isinstance(item, dict) or item.get("type") not in {"text", "formula"}]
    if isinstance(value, dict):
        return {key: visual_state(item) for key, item in value.items()}
    return value


def run_lab_program(program: str, input_values: dict[str, float], work_dir: Path) -> dict[str, Any]:
    work_dir.mkdir(parents=True, exist_ok=True)
    try:
        completed = subprocess.run(
            ["node", "--permission", "--max-old-space-size=96", "-e", LAB_RUNNER],
            input=json.dumps({"program": program, "input": input_values}),
            cwd=work_dir,
            capture_output=True,
            text=True,
            timeout=15,
            encoding="utf-8",
            errors="replace",
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        return {"ok": False, "error": f"{type(exc).__name__}: {exc}"}
    if completed.returncode != 0:
        return {"ok": False, "error": (completed.stderr or completed.stdout)[:400]}
    try:
        view = json.loads(completed.stdout)
    except ValueError as exc:
        return {"ok": False, "error": f"输出不是 JSON：{exc}；{completed.stdout[:200]}"}
    if not isinstance(view, dict) or not isinstance(nodes := view.get("nodes"), list):
        return {"ok": False, "error": "输出缺少 ViewAST 图形节点"}
    metrics = view.get("metrics")
    signature = json.dumps(visual_state(nodes), sort_keys=True, ensure_ascii=False)
    return {
        "ok": True,
        "metrics": metrics if isinstance(metrics, dict) else {},
        "node_count": len(nodes),
        "view_hash": hashlib.sha256(signature.encode("utf-8")).hexdigest(),
        "view": view,
    }

def perturb(params: list[dict[str, Any]]) -> dict[str, float]:
    values: dict[str, float] = {}
    for param in params:
        low = float(param.get("min", 0))
        high = float(param.get("max", 1))
        default = float(param.get("default", 0))
        step = float(param.get("step") or 0)
        if high <= low:
            values[str(param["id"])] = default
            continue
        midpoint = (low + high) / 2
        candidate = low + 0.75 * (high - low) if default <= midpoint else low + 0.2 * (high - low)
        if step > 0:
            # 与真实滑块一致：取值必须落在 min + k*step 网格上，否则程序取整会让复核误判。
            candidate = low + round((candidate - low) / step) * step
        candidate = min(high, max(low, candidate))
        if abs(candidate - default) < 1e-12:
            candidate = high if default != high else low
        values[str(param["id"])] = round(candidate, 6)
    return values


def verify_lab(lab: dict[str, Any], work_dir: Path) -> dict[str, Any]:
    params = [param for param in lab.get("params") or [] if isinstance(param, dict)]
    defaults = {str(param["id"]): float(param["default"]) for param in params}
    defaults.update({"t": 0.5, "step": 1})
    second = perturb(params)
    second.update({"t": 0.5, "step": 1})

    run_default = run_lab_program(str(lab.get("program") or ""), defaults, work_dir)
    run_second = run_lab_program(str(lab.get("program") or ""), second, work_dir)
    stops = sorted(float(stop["t"]) for stop in (lab.get("timeline") or {}).get("stops") or [])
    times = sorted({0.0, 0.1, 0.25, 0.5, 0.75, 0.95, 1.0, *stops})
    timeline_runs = [
        run_lab_program(str(lab.get("program") or ""), {
            **defaults, "t": t, "step": max(0, sum(stop <= t for stop in stops) - 1)
        }, work_dir)
        for t in times
    ]

    checks = []
    for check in lab.get("math_checks") or []:
        if not isinstance(check, dict):
            continue
        key = str(check.get("key") or "")
        formula = str(check.get("formula") or "")
        tolerance = float(check.get("tolerance") or 1e-6)
        row: dict[str, Any] = {
            "key": key,
            "formula": formula,
            "source": check.get("source"),
            "tolerance": tolerance,
            "sets": [],
        }
        for label, inputs, run in (("default", defaults, run_default), ("perturbed", second, run_second)):
            expected, error = evaluate_formula(formula, inputs)
            actual = (run.get("metrics") or {}).get(key) if run.get("ok") else None
            diff = None
            if isinstance(actual, (int, float)) and expected is not None:
                diff = abs(float(actual) - expected)
            row["sets"].append(
                {
                    "label": label,
                    "inputs": {key2: inputs[key2] for key2 in list(defaults) + ["step"] if key2 in inputs},
                    "python_value": expected,
                    "lab_value": actual,
                    "abs_error": diff,
                    "pass": bool(diff is not None and diff <= max(tolerance, abs(expected or 0) * 1e-6, 1e-9)),
                    "formula_error": error,
                }
            )
        checks.append(row)

    program_ok = bool(run_default.get("ok") and run_second.get("ok"))
    param_changes = False
    if program_ok:
        metrics_a = run_default.get("metrics") or {}
        metrics_b = run_second.get("metrics") or {}
        if metrics_a != metrics_b:
            param_changes = True
        if run_default.get("view_hash") != run_second.get("view_hash"):
            param_changes = True
    timeline_changes = all(run.get("ok") for run in timeline_runs) and len({
        run["view_hash"] for run in timeline_runs
    }) > 1
    return {
        "program_ok": program_ok,
        "program_error": run_default.get("error") or run_second.get("error"),
        "param_sets": {"default": defaults, "perturbed": second},
        "default_run": {key: run_default.get(key) for key in ("ok", "metrics", "node_count", "view_hash", "error")},
        "perturbed_run": {key: run_second.get(key) for key in ("ok", "metrics", "node_count", "view_hash", "error")},
        "params_change_view": param_changes,
        "timeline_change_view": timeline_changes,
        "timeline_samples": times,
        "math_checks": checks,
        "math_checks_pass": bool(checks) and all(
            item["pass"] for row in checks for item in row["sets"] if item.get("lab_value") is not None
        ) and all(all(item["pass"] for item in row["sets"]) for row in checks),
        "math_checks_count": len(checks),
    }


def param_quality(params: list[dict[str, Any]], text: str) -> dict[str, Any]:
    lowered = text.lower()
    hits = 0
    rows = []
    for param in params:
        label = str(param.get("label") or "")
        ident = str(param.get("id") or "")
        probe = label.replace("τ", "t").strip()
        matched = False
        for token in (probe, ident, probe.split("(")[0], probe.split(" ")[0]):
            token = token.strip()
            if len(token) >= 2 and token.lower() in lowered:
                matched = True
                break
        hits += int(matched)
        rows.append({"id": ident, "label": label, "in_page_text": matched})
    return {"params": len(params), "label_hits": hits, "rows": rows}


def read_document(client: Cloud, material_id: str) -> dict[str, Any] | None:
    response = client.get(f"/api/v1/materials/{material_id}/document")
    if response.status_code != 200:
        log(f"    读取文档失败：{error_message(response)}")
        return None
    return response.json()["data"]


def collect_recommendations(client: Cloud, material_id: str) -> list[dict[str, Any]]:
    response = client.get(f"/api/v1/materials/{material_id}/ai-recommendations")
    if response.status_code != 200:
        log(f"    推荐页读取失败：{error_message(response)}")
        return []
    return response.json()["data"].get("recommended_pages") or []


def generate_lab(client: Cloud, material_id: str, page_no: int, work_dir: Path) -> dict[str, Any]:
    response, elapsed = post_with_retry(
        client, f"/api/v1/materials/{material_id}/pages/{page_no}/ai-lab", {"force": False}, attempts=2
    )
    record: dict[str, Any] = {
        "page_no": page_no,
        "http": response.status_code if response is not None else None,
        "elapsed_s": elapsed,
        "generated_at": now_iso(),
    }
    if response is None or response.status_code != 200:
        record["ok"] = False
        record["error"] = error_message(response) if response is not None else "无响应"
        return record
    payload = response.json().get("data") or {}
    lab = payload.get("lab")
    record["ok"] = isinstance(lab, dict)
    record["cached"] = bool(payload.get("cached"))
    record["model"] = payload.get("model")
    if not record["ok"]:
        record["error"] = "响应缺少 lab"
        return record
    record["lab"] = lab
    record["verification"] = verify_lab(lab, work_dir)
    return record


def ask_page_question(client: Cloud, material_id: str, deck_id: str) -> dict[str, Any]:
    page_no, question, language, expected = QA_TARGETS[deck_id]
    record: dict[str, Any] = {
        "page_no": page_no,
        "question": question,
        "expected_terms": expected,
        "ok": False,
    }
    started = time.monotonic()
    try:
        response = client.post(f"/api/v1/materials/{material_id}/pages/{page_no}/learning-qa", {"question": question})
        record["http"] = response.status_code
        if response.status_code != 200:
            record["error"] = error_message(response)
            return record
        data = response.json().get("data") or {}
        answer = data.get("answer") or ""
        cn = len(re.findall(r"[\u3400-\u9fff]", answer))
        en = len(re.findall(r"\b[A-Za-z]{2,}\b", answer))
        language_ok = cn >= 12 if language == "zh" else en >= 12 and en >= cn
        hits = [next((term for term in terms if term.casefold() in answer.casefold()), None) for terms in expected]
        record.update(answer=answer, answer_length=len(answer), language=language, language_ok=language_ok,
                      term_hits=hits, pages_cited=data.get("pages"),
                      degraded_text_only=data.get("degraded_text_only"),
                      ok=bool(answer.strip()) and language_ok and all(hits))
    except (RequestException, ValueError) as exc:
        record["error"] = f"{type(exc).__name__}: {exc}"
    finally:
        record["elapsed_s"] = round(time.monotonic() - started, 3)
    return record


def pick_boundary_page(document: dict[str, Any]) -> int | None:
    best: tuple[int, str] | None = None
    for page in document.get("pages") or []:
        page_no = int(page["page_no"])
        if page_no == 1:
            continue
        nodes = visible_nodes(page)
        text = " ".join(str(node.get("text") or "") for node in nodes).strip()
        has_figure = any(node.get("type") in {"image", "vector"} for node in nodes)
        if len(text) < 80 and has_figure:
            return page_no
        if best is None or len(text) < len(best[1]):
            best = (page_no, text)
    return best[0] if best else None


def main() -> int:
    parser = argparse.ArgumentParser(description="真实课件阶段二深度评测")
    parser.add_argument("--base-url", default="http://113.44.129.92:8080")
    parser.add_argument("--only", default="")
    parser.add_argument("--pages", default="", help="显式指定实验页，如 S01:7,8,10;S03:7,8,9")
    parser.add_argument("--skip-boundary", action="store_true", help="跳过边界降级样本，单独收尾")
    options = parser.parse_args()
    page_overrides: dict[str, list[int]] = {}
    for chunk in options.pages.split(";"):
        if ":" not in chunk:
            continue
        deck_key, raw_pages = chunk.split(":", 1)
        numbers = [int(item) for item in raw_pages.replace("，", ",").split(",") if item.strip().isdigit()]
        if numbers:
            page_overrides[deck_key.strip().upper()] = numbers
    if not RESULT_PATH.is_file() or not STATE_PATH.is_file():
        log("缺少阶段一结果或会话状态，请先运行 run_eval.py")
        return 2
    state = load_json(STATE_PATH)
    results = load_json(RESULT_PATH)
    stage1 = {deck["id"]: deck for deck in results.get("stage1", {}).get("decks", [])}
    client = Cloud(options.base_url, state["session"])

    selected = [deck_id for deck_id in CORE_DECKS if deck_id in stage1]
    if options.only:
        wanted = {item.strip().upper() for item in options.only.split(",") if item.strip()}
        selected = [deck_id for deck_id in selected if deck_id in wanted]
    stage2: dict[str, Any] = results.setdefault("stage2", {})
    stage2.setdefault("decks", [])
    stage2["started_at"] = stage2.get("started_at") or now_iso()
    existing = {item["id"]: item for item in stage2["decks"] if item.get("id")}

    capabilities = client.get("/api/v1/ppt-ai/capabilities")
    if capabilities.status_code == 200:
        data = capabilities.json().get("data") or {}
        stage2["capabilities"] = {
            "version": data.get("version"),
            "operators": [item.get("operator_id") for item in data.get("registry") or [] if isinstance(item, dict)],
        }
    WORK_DIR.mkdir(exist_ok=True)

    for deck_id in selected:
        deck_stage1 = stage1[deck_id]
        material_id = deck_stage1.get("material_id")
        if not material_id:
            log(f"[{deck_id}] 阶段一无 material_id，跳过")
            continue
        if deck_id in existing and existing[deck_id].get("finished_at") and not options.only:
            log(f"[{deck_id}] 阶段二已完成，跳过")
            continue
        log(f"===== [{deck_id}] {deck_stage1.get('filename')} =====")
        document = read_document(client, material_id)
        if document is None:
            continue
        texts = page_texts(document)
        recommendations = collect_recommendations(client, material_id)
        log(f"  推荐页：{[(item.get('page_no'), item.get('reason')) for item in recommendations]}")
        # 推荐接口会对命中配方的页面异步预热；先让出时间片，避免紧接着的生成请求 429。
        time.sleep(10)
        record: dict[str, Any] = {
            "id": deck_id,
            "filename": deck_stage1.get("filename"),
            "subject": deck_stage1.get("subject"),
            "material_id": material_id,
            "recommendations": recommendations,
            "experiments": [],
            "started_at": now_iso(),
        }
        fixed_pages = page_overrides.get(deck_id) or (results.get("round1", {}).get("experiment_pages") or {}).get(deck_id)
        pages = fixed_pages or choose_pages(document, texts, recommendations)
        log(f"  实际实验页：{pages}")
        successes = 0
        for page_no in pages:
            if successes >= 2 and not fixed_pages:
                break
            log(f"  生成实验 p{page_no} ...")
            experiment = generate_lab(client, material_id, page_no, WORK_DIR)
            if experiment.get("ok"):
                successes += 1
                lab = experiment["lab"]
                experiment["param_quality"] = param_quality(lab.get("params") or [], texts.get(page_no, ""))
                experiment["page_excerpt"] = texts.get(page_no, "")[:800]
                verification = experiment["verification"]
                log(
                    "   → 参数 %d 个，math_checks %d 条，数值复核 %s，参数联动 %s，时间轴演化 %s"
                    % (
                        len(lab.get("params") or []),
                        verification["math_checks_count"],
                        "通过" if verification["math_checks_pass"] else "未通过/无公式",
                        verification["params_change_view"],
                        verification["timeline_change_view"],
                    )
                )
            else:
                log(f"   → 失败：{experiment.get('error')}")
            record["experiments"].append(experiment)
            time.sleep(3)

        record["finished_at"] = now_iso()
        stage2["decks"] = [item for item in stage2["decks"] if item.get("id") != deck_id]
        stage2["decks"].append(record)
        stage2["decks"].sort(key=lambda item: CORE_DECKS.index(item["id"]) if item["id"] in CORE_DECKS else 99)
        save_results(results)

    # 边界与诚实降级：3 页非量化内容
    stage2.setdefault("boundary", [])
    boundary_ids = {item.get("id") for item in stage2["boundary"] if isinstance(item, dict)}
    for deck_id, fixed_page in (() if options.skip_boundary else BOUNDARY_TARGETS):
        label = f"{deck_id}:p{fixed_page or 'auto'}"
        if label in boundary_ids:
            continue
        deck_stage1 = stage1.get(deck_id)
        if not deck_stage1 or not deck_stage1.get("material_id"):
            continue
        material_id = deck_stage1["material_id"]
        document = read_document(client, material_id)
        if document is None:
            continue
        page_no = fixed_page or pick_boundary_page(document)
        if not page_no:
            continue
        texts = page_texts(document)
        log(f"===== 边界降级 [{deck_id}] p{page_no} =====")
        record = {
            "id": label,
            "deck_id": deck_id,
            "page_no": page_no,
            "page_excerpt": texts.get(page_no, "")[:500],
            "started_at": now_iso(),
        }
        experiment = generate_lab(client, material_id, page_no, WORK_DIR)
        record["experiment"] = experiment
        if experiment.get("ok"):
            verification = experiment["verification"]
            record["honest"] = bool(
                verification["math_checks_count"] == 0
                or any("无" in str(item) for item in lab_explain(experiment["lab"]))
            )
            record["note"] = (
                "生成定性交互示意（无 math_checks，未编造定量公式）"
                if verification["math_checks_count"] == 0
                else "生成了显式公式实验，需人工核对是否忠于本页"
            )
        else:
            record["honest"] = True
            record["note"] = "系统明确拒绝生成并给出可读原因（诚实降级）"
        record["finished_at"] = now_iso()
        stage2["boundary"].append(record)
        log(f"   → {record.get('note')}")
        save_results(results)
        time.sleep(3)

    qa = stage2.setdefault("page_qa", {})
    for deck_id, (page_no, *_checks) in QA_TARGETS.items():
        if options.only and deck_id not in selected:
            continue
        if deck_id in qa and not options.only:
            continue
        deck = stage1.get(deck_id, {})
        if not deck.get("material_id"):
            continue
        log(f"===== 本页问答 [{deck_id}] p{page_no} =====")
        qa[deck_id] = ask_page_question(client, deck["material_id"], deck_id)
        log(f"   → HTTP {qa[deck_id].get('http')}，通过={qa[deck_id]['ok']}，耗时 {qa[deck_id]['elapsed_s']}s")
        save_results(results)
    stage2["finished_at"] = now_iso()
    save_results(results)
    log("阶段二完成，结果已写入 eval_results.json")
    (SCRIPT_DIR / "deep_eval.log").write_text("\n".join(LOG_LINES), encoding="utf-8")
    return 0


def lab_explain(lab: dict[str, Any]) -> list[str]:
    return [str(item) for item in lab.get("explain") or []]


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.exit(main())
