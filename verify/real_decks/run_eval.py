#!/usr/bin/env python3
"""真实课件（25 份）云端公网全链路阶段一评测脚本。

严格按 ``verify/real_decks/EVAL_PLAN.md`` 执行：串行上传 → 解析/渲染 → 结构还原度
→ 页面编辑准备度 → 导出与离线交付往返。所有数据来自 ``--base-url`` 指向的云端环境。

用法::

    py -3.11 verify/real_decks/run_eval.py --base-url http://113.44.129.92:8080
    py -3.11 verify/real_decks/run_eval.py --base-url ... --only S01,S13 --skip-export
"""
from __future__ import annotations

import argparse
import io
import json
import logging
import os
import re
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import requests

SCRIPT_DIR = Path(__file__).resolve().parent
MANIFEST_PATH = SCRIPT_DIR / "manifest.json"
PROFILE_PATH = SCRIPT_DIR / "profile.json"
STATE_PATH = SCRIPT_DIR / ".eval_state.json"
RESULT_PATH = SCRIPT_DIR / "eval_results.json"
LOG_PATH = SCRIPT_DIR / "eval_run.log"

TERMINAL_STAGES = {"awaiting_confirmation", "ready"}
FAILED_STAGES = {"failed"}

DEFAULT_TIMEOUT = (20, 180)
UPLOAD_TIMEOUT = (30, 900)
EXPORT_TIMEOUT = (20, 900)
JOB_TIMEOUT_S = 1200
PREPARE_TIMEOUT_S = 300

GARBLED_RE = re.compile(r"[\ufb00-\ufb06]|C\u00b8|\ufffd")
HEX_RE = re.compile(r"^#?([0-9a-fA-F]{6}|[0-9a-fA-F]{3})$")

#: 抽检离线 HTML 与在线分享闭环的样本（覆盖中英文理科与商业）。
OFFLINE_SHARE_SAMPLE = {"S01", "S05", "S15", "S19", "B01"}

LOGGER = logging.getLogger("real_decks.eval")


def setup_logging() -> None:
    LOGGER.setLevel(logging.INFO)
    LOGGER.handlers.clear()
    formatter = logging.Formatter("%(asctime)s %(levelname)s %(message)s", "%H:%M:%S")
    stream = logging.StreamHandler(sys.stdout)
    stream.setFormatter(formatter)
    LOGGER.addHandler(stream)
    file_handler = logging.FileHandler(LOG_PATH, mode="a", encoding="utf-8")
    file_handler.setFormatter(formatter)
    LOGGER.addHandler(file_handler)


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def deck_entries() -> list[dict[str, Any]]:
    manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    profile = {item["filename"]: item for item in json.loads(PROFILE_PATH.read_text(encoding="utf-8"))}
    entries: list[dict[str, Any]] = []
    counters = {"stem": 0, "business": 0}
    prefixes = {"stem": "S", "business": "B"}
    for item in manifest:
        category = item["category"]
        counters[category] += 1
        deck_id = f"{prefixes[category]}{counters[category]:02d}"
        meta = profile.get(item["filename"], {})
        path = SCRIPT_DIR / category / item["filename"]
        entries.append(
            {
                "id": deck_id,
                "category": category,
                "filename": item["filename"],
                "subject": item.get("subject", ""),
                "source": item.get("source", ""),
                "path": path,
                "format": meta.get("format", path.suffix.lstrip(".").upper()),
                "expected_pages": int(meta.get("pages") or 0),
                "size_mb": meta.get("size_mb"),
                "source_counts": {
                    "texts": meta.get("texts"),
                    "omml": meta.get("omml"),
                    "ole": meta.get("ole"),
                    "charts": meta.get("charts"),
                    "tables": meta.get("tables"),
                    "groups": meta.get("groups"),
                    "pics": meta.get("pics"),
                    "chars": meta.get("chars"),
                    "drawings": meta.get("drawings"),
                },
            }
        )
    return entries


class CloudClient:
    def __init__(self, base_url: str) -> None:
        self.base_url = base_url.rstrip("/")
        self.session = requests.Session()
        user_agent = "wanxiang-real-deck-eval/1.0"
        self.session.headers.update({"User-Agent": user_agent, "X-Requested-With": "eval"})
        self.csrf_token: str | None = None
        self.session_id: str | None = None
        self.anonymous = requests.Session()
        self.anonymous.headers.update({"User-Agent": user_agent})

    # -- 基础请求 ---------------------------------------------------------
    def url(self, path: str) -> str:
        if path.startswith("http"):
            return path
        return f"{self.base_url}{path}"

    def get(self, path: str, *, params: dict[str, Any] | None = None, timeout: Any = DEFAULT_TIMEOUT) -> requests.Response:
        return self.session.get(self.url(path), params=params, timeout=timeout)

    def delete(self, path: str, *, timeout: Any = DEFAULT_TIMEOUT) -> requests.Response:
        return self.session.delete(self.url(path), timeout=timeout)

    def post_json(self, path: str, payload: Any | None = None, *, timeout: Any = DEFAULT_TIMEOUT) -> requests.Response:
        return self.session.post(self.url(path), json=payload if payload is not None else {}, timeout=timeout)

    def post_file(self, path: str, filename: str, data: bytes, content_type: str, *, timeout: Any = UPLOAD_TIMEOUT) -> requests.Response:
        return self.session.post(
            self.url(path),
            files={"file": (filename, io.BytesIO(data), content_type)},
            timeout=timeout,
        )

    # -- 会话 -------------------------------------------------------------
    def ensure_session(self, state: dict[str, Any] | None = None) -> None:
        if state and state.get("base_url") == self.base_url and state.get("session", {}).get("csrf_token"):
            self.session.cookies.set(
                state["session"].get("cookie_name", "xiangsheng_session"),
                state["session"]["cookie_value"],
                domain=self._cookie_domain(),
            )
            self.csrf_token = state["session"]["csrf_token"]
            self.session_id = state["session"].get("session_id")
            self.session.headers["X-CSRF-Token"] = self.csrf_token
            probe = self.get("/api/v1/sessions/current")
            if probe.status_code == 200:
                LOGGER.info("复用已有云端评测会话 %s", self.session_id)
                return
            LOGGER.info("已有会话失效（HTTP %s），重新创建访客会话", probe.status_code)
        self.create_session()

    def _cookie_domain(self) -> str:
        return self.base_url.split("//", 1)[-1].split(":", 1)[0]

    def create_session(self) -> None:
        response = self.session.post(self.url("/api/v1/sessions"), json={}, timeout=DEFAULT_TIMEOUT)
        response.raise_for_status()
        data = response.json()["data"]
        self.csrf_token = data["csrf_token"]
        self.session_id = data["session_id"]
        self.session.headers["X-CSRF-Token"] = self.csrf_token
        LOGGER.info("创建访客会话 %s", self.session_id)

    def session_state(self) -> dict[str, Any]:
        cookie_name = "xiangsheng_session"
        cookie_value = self.session.cookies.get(cookie_name) or ""
        for cookie in self.session.cookies:
            if "session" in cookie.name:
                cookie_name = cookie.name
                cookie_value = cookie.value
                break
        return {
            "session_id": self.session_id,
            "csrf_token": self.csrf_token,
            "cookie_name": cookie_name,
            "cookie_value": cookie_value,
        }


def error_message(response: requests.Response) -> str:
    try:
        payload = response.json()
    except ValueError:
        return f"HTTP {response.status_code}: {response.text[:300]}"
    error = payload.get("error") if isinstance(payload, dict) else None
    if isinstance(error, dict):
        return f"{response.status_code} {error.get('code')}: {error.get('message')}"
    return f"HTTP {response.status_code}: {json.dumps(payload, ensure_ascii=False)[:300]}"


def content_type_for(path: Path) -> str:
    return {
        ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        ".pdf": "application/pdf",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".png": "image/png",
    }.get(path.suffix.lower(), "application/octet-stream")


def poll_job(client: CloudClient, job_id: str, timeout_s: int = JOB_TIMEOUT_S) -> dict[str, Any]:
    started = time.monotonic()
    stages: list[dict[str, Any]] = []
    last_stage = None
    final: dict[str, Any] = {"job_id": job_id, "stages": stages, "stage": None, "error": None}
    while True:
        response = client.get(f"/api/v1/jobs/{job_id}")
        elapsed = round(time.monotonic() - started, 3)
        if response.status_code != 200:
            final.update(stage="poll_failed", error=error_message(response), elapsed_s=elapsed)
            return final
        data = response.json()["data"]
        stage = data.get("stage")
        if stage != last_stage:
            stages.append({"stage": stage, "at_s": elapsed, "progress_pct": data.get("progress_pct")})
            last_stage = stage
            LOGGER.info("  job %s → %s (%.1fs)", job_id, stage, elapsed)
        if stage in TERMINAL_STAGES:
            final.update(stage=stage, elapsed_s=elapsed, updated_at=data.get("updated_at"))
            return final
        if stage in FAILED_STAGES:
            final.update(
                stage="failed",
                elapsed_s=elapsed,
                error=data.get("error"),
                updated_at=data.get("updated_at"),
            )
            return final
        if elapsed > timeout_s:
            final.update(stage="timeout", elapsed_s=elapsed, error=f"任务在 {timeout_s}s 内未完成")
            return final
        time.sleep(2)


def fetch_renders(client: CloudClient, material_id: str) -> dict[str, Any]:
    response = client.get(f"/api/v1/materials/{material_id}/renders")
    if response.status_code != 200:
        return {"ok": False, "error": error_message(response)}
    return {"ok": True, "data": response.json()["data"]}


def check_render_pages(client: CloudClient, material_id: str, pages: list[dict[str, Any]]) -> dict[str, Any]:
    """逐页校验渲染图可检索且非空；优先取 240px 缩略图，失败时回退原图。"""
    failures: list[dict[str, Any]] = []
    zero_bytes: list[int] = []
    thumbnail_calls = 0
    full_calls = 0
    total_bytes = 0
    started = time.monotonic()
    for index, page in enumerate(pages, 1):
        page_no = page.get("page_no")
        image_url = page.get("image_url") or ""
        declared = page.get("bytes")
        if not image_url:
            failures.append({"page_no": page_no, "reason": "缺少 image_url"})
            continue
        path = f"/api/v1/materials/{material_id}/{image_url}"
        response = client.get(path, params={"w": 240})
        thumbnail_calls += 1
        if response.status_code != 200 or not response.content:
            response = client.get(path)
            full_calls += 1
        if response.status_code != 200:
            failures.append({"page_no": page_no, "reason": error_message(response)})
            continue
        if not response.content:
            zero_bytes.append(page_no)
        size = len(response.content)
        total_bytes += size
        if isinstance(declared, int) and declared <= 0:
            zero_bytes.append(page_no)
        if index % 50 == 0:
            LOGGER.info("  页图校验 %d/%d（%.1fs）", index, len(pages), time.monotonic() - started)
    return {
        "pages_checked": len(pages),
        "failures": failures,
        "zero_bytes_pages": sorted(set(zero_bytes)),
        "thumbnail_calls": thumbnail_calls,
        "full_calls": full_calls,
        "downloaded_bytes": total_bytes,
        "elapsed_s": round(time.monotonic() - started, 3),
    }


def color_hex(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    value = value.strip()
    if value.startswith("rgb("):
        numbers = re.findall(r"\d+", value)
        if len(numbers) >= 3:
            return "#" + "".join(f"{int(number) & 255:02x}" for number in numbers[:3])
        return None
    match = HEX_RE.match(value)
    if not match:
        return None
    digits = match.group(1)
    if len(digits) == 3:
        digits = "".join(ch * 2 for ch in digits)
    return f"#{digits.lower()}"


def relative_luminance(hex_color: str) -> float:
    channels = [int(hex_color[i : i + 2], 16) / 255 for i in (1, 3, 5)]

    def linearize(channel: float) -> float:
        return channel / 12.92 if channel <= 0.03928 else ((channel + 0.055) / 1.055) ** 2.4

    red, green, blue = (linearize(channel) for channel in channels)
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue


def visible_nodes(page: dict[str, Any]) -> list[dict[str, Any]]:
    return [node for node in page.get("nodes") or [] if not node.get("deleted") and not node.get("hidden")]


def analyze_document(document: dict[str, Any]) -> dict[str, Any]:
    pages = document.get("pages") or []
    type_counts: dict[str, int] = {}
    total_nodes = 0
    whole_group_count = 0
    whole_group_page_samples: list[dict[str, Any]] = []
    fallback_pages: list[int] = []
    whole_page_raster_pages: list[int] = []
    native_ready_pages = 0
    fallback_nodes = 0
    table_nodes = 0
    table_rows = 0
    chart_nodes = 0
    chart_with_data = 0
    formula_fallback_nodes = 0
    garbled_hits: list[dict[str, Any]] = []
    dark_pages: list[int] = []
    dark_black_text: list[dict[str, Any]] = []
    large_dark_shape_pages: list[int] = []

    def scan_text(text: str, page_no: int, node_id: str) -> None:
        if not text:
            return
        match = GARBLED_RE.search(text)
        if match and len(garbled_hits) < 20:
            start = max(0, match.start() - 12)
            garbled_hits.append(
                {
                    "page_no": page_no,
                    "node_id": node_id,
                    "token": match.group(0),
                    "sample": text[start : match.start() + 20],
                }
            )

    for page in pages:
        page_no = page.get("page_no")
        nodes = visible_nodes(page)
        total_nodes += len(nodes)
        for node in nodes:
            kind = str(node.get("type") or "unknown")
            type_counts[kind] = type_counts.get(kind, 0) + 1
            if node.get("whole_group"):
                whole_group_count += 1
                if len(whole_group_page_samples) < 10:
                    whole_group_page_samples.append({"page_no": page_no, "node_id": node.get("id")})
            if node.get("native_fallback"):
                fallback_nodes += 1
                if kind in {"shape", "text", "image"} and not node.get("whole_group"):
                    formula_fallback_nodes += 1
            if kind == "table":
                table_nodes += 1
                rows = node.get("table") or []
                table_rows += len(rows)
            if kind == "chart":
                chart_nodes += 1
                chart = node.get("chart") or {}
                if chart.get("categories"):
                    chart_with_data += 1
            scan_text(str(node.get("text") or ""), page_no, str(node.get("id")))
            for paragraph in node.get("paragraphs") or []:
                if isinstance(paragraph, dict):
                    scan_text(str(paragraph.get("text") or ""), page_no, str(node.get("id")))
        if page.get("native_fallback"):
            fallback_pages.append(page_no)
        if page.get("native_ready"):
            native_ready_pages += 1
        if page.get("rendered_only") or not page.get("native_ready"):
            whole_page_raster_pages.append(page_no)

        background = color_hex(page.get("background_color"))
        is_dark = bool(background and relative_luminance(background) < 0.35)
        if is_dark:
            dark_pages.append(page_no)
        for node in nodes:
            if not is_dark:
                continue
            if str(node.get("type")) not in {"text", "shape"}:
                continue
            text = str(node.get("text") or "").strip()
            if not text:
                continue
            color = color_hex((node.get("style") or {}).get("color"))
            if color == "#000000" and len(dark_black_text) < 30:
                dark_black_text.append(
                    {"page_no": page_no, "node_id": node.get("id"), "text": text[:40]}
                )

        # 辅助信号：超过页面 60% 面积的深色填充图形相当于深色底。
        page_area = float(page.get("width") or 0) * float(page.get("height") or 0)
        if page_area > 0 and page_no not in dark_pages:
            for node in nodes:
                if str(node.get("type")) != "shape":
                    continue
                area = float(node.get("width") or 0) * float(node.get("height") or 0)
                fill = color_hex((node.get("style") or {}).get("fill"))
                if area >= page_area * 0.6 and fill and relative_luminance(fill) < 0.35:
                    large_dark_shape_pages.append(page_no)
                    break

    return {
        "total_pages": len(pages),
        "total_nodes": total_nodes,
        "type_counts": dict(sorted(type_counts.items())),
        "whole_group_count": whole_group_count,
        "whole_group_samples": whole_group_page_samples,
        "complex_fallback_pages": fallback_pages,
        "complex_fallback_page_ratio": round(len(fallback_pages) / len(pages), 4) if pages else 0.0,
        "native_ready_pages": native_ready_pages,
        "whole_page_raster_pages": whole_page_raster_pages,
        "whole_page_raster_ratio": round(len(whole_page_raster_pages) / len(pages), 4) if pages else 0.0,
        "native_fallback_nodes": fallback_nodes,
        "formula_or_ole_fallback_nodes": formula_fallback_nodes,
        "table_nodes": table_nodes,
        "table_rows": table_rows,
        "chart_nodes": chart_nodes,
        "chart_with_data": chart_with_data,
        "garbled_hits": garbled_hits,
        "dark_page_numbers": dark_pages,
        "dark_page_black_text": dark_black_text,
        "large_dark_shape_pages": large_dark_shape_pages,
        "revision": document.get("revision"),
        "native_import_version": document.get("native_import_version"),
        "schema_version": document.get("schema_version"),
    }


def choose_probe_pages(document: dict[str, Any]) -> list[int]:
    pages = document.get("pages") or []
    if not pages:
        return []
    numbers = [int(page["page_no"]) for page in pages]
    first, last = numbers[0], numbers[-1]
    densest = max(pages, key=lambda page: len(visible_nodes(page)))
    candidates = [first, int(densest["page_no"]), last]
    unique: list[int] = []
    for number in candidates:
        if number not in unique:
            unique.append(number)
    for number in numbers:
        if len(unique) >= 3:
            break
        if number not in unique:
            unique.append(number)
    return unique[:3]


def prepare_pages(client: CloudClient, material_id: str, page_numbers: list[int]) -> dict[str, Any]:
    items: list[dict[str, Any]] = []
    for page_no in page_numbers:
        started = time.monotonic()
        response = client.post_json(
            f"/api/v1/materials/{material_id}/document/pages/{page_no}/prepare", {}, timeout=(20, 120)
        )
        status = None
        error = None
        if response.status_code == 202:
            status = (response.json().get("data") or {}).get("status")
        else:
            error = error_message(response)
        while status in {"queued", "preparing"} and time.monotonic() - started < PREPARE_TIMEOUT_S:
            time.sleep(2)
            again = client.post_json(
                f"/api/v1/materials/{material_id}/document/pages/{page_no}/prepare",
                {},
                timeout=(20, 120),
            )
            if again.status_code != 202:
                error = error_message(again)
                break
            status = (again.json().get("data") or {}).get("status")
        elapsed = round(time.monotonic() - started, 3)
        items.append(
            {
                "page_no": page_no,
                "status": status,
                "elapsed_s": elapsed,
                "error": error,
            }
        )
        LOGGER.info("  prepare p%d → %s (%.1fs)", page_no, status, elapsed)
    document = client.get(f"/api/v1/materials/{material_id}/document")
    preparation: dict[int, dict[str, Any]] = {}
    if document.status_code == 200:
        for page in document.json()["data"].get("pages") or []:
            preparation[int(page["page_no"])] = page.get("preparation") or {}
    for item in items:
        prep = preparation.get(item["page_no"]) or {}
        item["preparation_status"] = prep.get("status")
        item["frozen_ids"] = prep.get("frozen_ids") or []
        item["frozen_ids_count"] = len(item["frozen_ids"])
        item["fallback_status"] = prep.get("fallback_status")
    ok = all(
        item.get("status") == "ready" and (item.get("preparation_status") in {"ready", None})
        for item in items
    )
    return {"ok": ok, "items": items}


def load_pptx_slide_count(blob: bytes) -> tuple[bool, int, str | None]:
    try:
        from pptx import Presentation

        presentation = Presentation(io.BytesIO(blob))
        return True, len(presentation.slides), None
    except Exception as exc:  # noqa: BLE001 - 校验失败原因必须如实记录
        return False, 0, f"{type(exc).__name__}: {exc}"


def export_roundtrip(client: CloudClient, material_id: str, expected_pages: int, work_dir: Path) -> dict[str, Any]:
    result: dict[str, Any] = {}
    # PPTX 导出
    started = time.monotonic()
    response = client.get(f"/api/v1/materials/{material_id}/export-pptx", timeout=EXPORT_TIMEOUT)
    if response.status_code == 200 and response.content:
        valid, slides, error = load_pptx_slide_count(response.content)
        result["pptx"] = {
            "ok": valid,
            "http": response.status_code,
            "bytes": len(response.content),
            "slides": slides,
            "page_match": slides == expected_pages,
            "elapsed_s": round(time.monotonic() - started, 3),
            "error": error,
        }
        (work_dir / f"{material_id}.pptx").write_bytes(response.content)
    else:
        result["pptx"] = {
            "ok": False,
            "http": response.status_code,
            "bytes": len(response.content or b""),
            "elapsed_s": round(time.monotonic() - started, 3),
            "error": error_message(response),
        }

    # 工程包导出 → 重新导入
    started = time.monotonic()
    response = client.get(f"/api/v1/materials/{material_id}/project-package", timeout=EXPORT_TIMEOUT)
    package_result: dict[str, Any] = {
        "export_ok": False,
        "http": response.status_code,
        "bytes": len(response.content or b""),
        "export_elapsed_s": round(time.monotonic() - started, 3),
        "error": None,
    }
    if response.status_code == 200 and response.content:
        package_result["export_ok"] = True
        started = time.monotonic()
        imported = client.post_file(
            "/api/v1/project-packages/import",
            f"{material_id}.xsproj",
            response.content,
            "application/zip",
            timeout=EXPORT_TIMEOUT,
        )
        package_result["import_http"] = imported.status_code
        package_result["import_elapsed_s"] = round(time.monotonic() - started, 3)
        if imported.status_code in (200, 201):
            payload = imported.json().get("data") or {}
            imported_id = payload.get("material_id")
            package_result["imported_material_id"] = imported_id
            package_result["import_page_count"] = payload.get("page_count")
            if imported_id:
                imported_doc = client.get(f"/api/v1/materials/{imported_id}/document")
                if imported_doc.status_code == 200:
                    data = imported_doc.json()["data"]
                    analysis = analyze_document(data)
                    package_result["document_pages"] = analysis["total_pages"]
                    package_result["document_nodes"] = analysis["total_nodes"]
                    package_result["page_match"] = analysis["total_pages"] == expected_pages
                    package_result["ok"] = package_result["page_match"]
                else:
                    package_result["ok"] = False
                    package_result["error"] = f"导入后读取文档失败：{error_message(imported_doc)}"
                client.delete(f"/api/v1/materials/{imported_id}")
        else:
            package_result["ok"] = False
            package_result["error"] = error_message(imported)
    else:
        package_result["ok"] = False
        package_result["error"] = error_message(response)
    result["project_package"] = package_result
    return result


def offline_and_share(client: CloudClient, material_id: str, work_dir: Path) -> dict[str, Any]:
    result: dict[str, Any] = {}
    started = time.monotonic()
    response = client.post_json(
        f"/api/v1/materials/{material_id}/export-html", {"mode": "original_only"}, timeout=EXPORT_TIMEOUT
    )
    html_ok = response.status_code == 200 and bool(response.content)
    text_head = response.content[:4000].decode("utf-8", errors="ignore") if html_ok else ""
    result["offline_html"] = {
        "ok": html_ok,
        "http": response.status_code,
        "bytes": len(response.content or b""),
        "has_export_data": "export-data" in text_head,
        "elapsed_s": round(time.monotonic() - started, 3),
        "error": None if html_ok else error_message(response),
    }
    if html_ok:
        (work_dir / f"{material_id}.html").write_bytes(response.content)

    publish = client.post_json(f"/api/v1/materials/{material_id}/publish", {"mode": "original_only"})
    share: dict[str, Any] = {"publish_ok": publish.status_code in (200, 201)}
    if share["publish_ok"]:
        payload = publish.json().get("data") or {}
        share_id = payload.get("share_id")
        share["share_id"] = share_id
        public_read = client.anonymous.get(client.url(f"/api/v1/p/{share_id}"), timeout=DEFAULT_TIMEOUT)
        share["public_read_status"] = public_read.status_code
        share["public_read_ok"] = public_read.status_code == 200
        if public_read.status_code == 200:
            data = public_read.json().get("data") or {}
            share["public_page_count"] = data.get("page_count")
        revoke = client.delete(f"/api/v1/materials/{material_id}/publish")
        share["revoke_ok"] = revoke.status_code == 200
        after = client.anonymous.get(client.url(f"/api/v1/p/{share_id}"), timeout=DEFAULT_TIMEOUT)
        share["after_revoke_status"] = after.status_code
        share["after_revoke_ok"] = after.status_code in (404, 410, 403)
        share["ok"] = bool(
            share["publish_ok"] and share.get("public_read_ok") and share.get("revoke_ok") and share.get("after_revoke_ok")
        )
    else:
        share["ok"] = False
        share["error"] = error_message(publish)
    result["share"] = share
    return result


def evaluate_deck(client: CloudClient, entry: dict[str, Any], options: argparse.Namespace, work_dir: Path) -> dict[str, Any]:
    deck_id = entry["id"]
    path: Path = entry["path"]
    result: dict[str, Any] = {
        "id": deck_id,
        "category": entry["category"],
        "filename": entry["filename"],
        "subject": entry["subject"],
        "format": entry["format"],
        "size_mb": entry["size_mb"],
        "expected_pages": entry["expected_pages"],
        "source_counts": entry["source_counts"],
        "started_at": now_iso(),
        "issues": [],
    }
    LOGGER.info("=== [%s] %s (%s, %.2f MB, %s 页) ===", deck_id, entry["filename"], entry["format"], path.stat().st_size / 1048576, entry["expected_pages"])
    if not path.is_file():
        result["upload_ok"] = False
        result["error"] = f"本地文件缺失：{path}"
        result["issues"].append({"severity": "P0", "detail": "语料文件缺失"})
        return result

    data = path.read_bytes()
    started = time.monotonic()
    try:
        upload = client.post_file("/api/v1/materials", entry["filename"], data, content_type_for(path))
    except requests.RequestException as exc:
        result.update(upload_ok=False, upload_error=f"{type(exc).__name__}: {exc}", total_elapsed_s=round(time.monotonic() - started, 3))
        result["issues"].append({"severity": "P0", "detail": f"上传请求异常：{exc}"})
        return result
    upload_elapsed = round(time.monotonic() - started, 3)
    result["upload_http"] = upload.status_code
    result["upload_elapsed_s"] = upload_elapsed
    if upload.status_code != 202:
        result.update(upload_ok=False, upload_error=error_message(upload))
        result["issues"].append({"severity": "P0", "detail": f"上传被拒绝：{error_message(upload)}"})
        result["total_elapsed_s"] = upload_elapsed
        return result

    accepted = upload.json().get("data") or {}
    material_id = accepted.get("material_id")
    job_id = accepted.get("job_id")
    result.update(upload_ok=True, material_id=material_id, job_id=job_id)
    client_state = client.session_state()
    LOGGER.info("  上传 202，material=%s job=%s（%.1fs）", material_id, job_id, upload_elapsed)

    job = poll_job(client, job_id)
    total_elapsed = round(time.monotonic() - started, 3)
    result["job"] = job
    result["total_elapsed_s"] = total_elapsed
    result["upload_parse_ok"] = job.get("stage") in TERMINAL_STAGES
    if not result["upload_parse_ok"]:
        result["issues"].append(
            {"severity": "P0", "detail": f"解析/渲染未完成：{job.get('stage')} {job.get('error')}"}
        )
        return result

    # -- 渲染产物 ---------------------------------------------------------
    renders = fetch_renders(client, material_id)
    if renders.get("ok"):
        render_data = renders["data"]
        pages = render_data.get("pages") or []
        result["renders"] = {
            "engine": render_data.get("engine"),
            "fidelity": render_data.get("fidelity"),
            "status": render_data.get("status"),
            "readable": render_data.get("readable"),
            "page_count": render_data.get("page_count"),
            "reason": render_data.get("reason"),
            "rendered_at": render_data.get("rendered_at"),
            "expected_pages": entry["expected_pages"],
            "page_match": int(render_data.get("page_count") or 0) == entry["expected_pages"],
        }
        result["rendered_pages"] = int(render_data.get("page_count") or 0)
        if not result["renders"]["page_match"]:
            result["issues"].append(
                {
                    "severity": "P0",
                    "detail": f"页数不吻合：原稿 {entry['expected_pages']} 页，渲染 {result['rendered_pages']} 页",
                }
            )
        LOGGER.info("  渲染完成：%s 页，引擎=%s", result["rendered_pages"], result["renders"]["engine"])
        checks = check_render_pages(client, material_id, pages)
        result["render_checks"] = checks
        if checks["failures"] or checks["zero_bytes_pages"]:
            result["issues"].append(
                {
                    "severity": "P0",
                    "detail": f"渲染页图缺失/空文件：failures={len(checks['failures'])}, zero={len(checks['zero_bytes_pages'])}",
                }
            )
        LOGGER.info(
            "  页图校验完成：%d/%d 通过（%.1fs, %.1f MB）",
            checks["pages_checked"] - len(checks["failures"]) - len(checks["zero_bytes_pages"]),
            checks["pages_checked"],
            checks["elapsed_s"],
            checks["downloaded_bytes"] / 1048576,
        )
    else:
        result["renders"] = {"ok": False, "error": renders.get("error")}
        result["issues"].append({"severity": "P0", "detail": f"渲染清单读取失败：{renders.get('error')}"})

    # -- 原生文档结构 -----------------------------------------------------
    document_response = client.get(f"/api/v1/materials/{material_id}/document")
    document: dict[str, Any] | None = None
    if document_response.status_code == 200:
        document = document_response.json()["data"]
        analysis = analyze_document(document)
        result["document"] = analysis
        LOGGER.info(
            "  文档结构：%d 节点，类型=%s，组合残留=%d，整页底图页=%d，复杂回退页=%d",
            analysis["total_nodes"],
            analysis["type_counts"],
            analysis["whole_group_count"],
            len(analysis["whole_page_raster_pages"]),
            len(analysis["complex_fallback_pages"]),
        )
        if analysis["whole_group_count"] > 0:
            result["issues"].append(
                {"severity": "P1", "detail": f"组合图形未展开残留 {analysis['whole_group_count']} 个"}
            )
        source_counts = entry["source_counts"]
        for kind, key in (("charts", "chart_with_data"), ("tables", "table_nodes")):
            expected = source_counts.get(kind)
            if isinstance(expected, int) and expected > 0 and analysis[key] < expected:
                result["issues"].append(
                    {
                        "severity": "P1",
                        "detail": f"原生{kind}留存不足：源 {expected}，导入 {analysis[key]}",
                    }
                )
        if analysis["dark_page_black_text"]:
            result["issues"].append(
                {
                    "severity": "P1",
                    "detail": f"深底黑字 {len(analysis['dark_page_black_text'])} 处（页 {sorted({item['page_no'] for item in analysis['dark_page_black_text']})}）",
                }
            )
        if analysis["garbled_hits"]:
            result["issues"].append(
                {
                    "severity": "P1",
                    "detail": f"疑似乱码/连字残留 {len(analysis['garbled_hits'])} 处",
                }
            )
    else:
        result["document"] = {"ok": False, "error": error_message(document_response)}
        result["issues"].append(
            {"severity": "P1", "detail": f"场景文档读取失败：{error_message(document_response)}"}
        )

    # -- 页面编辑准备度 ---------------------------------------------------
    if document and not options.skip_prepare:
        probes = choose_probe_pages(document)
        result["prepare"] = prepare_pages(client, material_id, probes)
        if not result["prepare"]["ok"]:
            result["issues"].append({"severity": "P1", "detail": "页面准备未全部就绪"})
    else:
        result["prepare"] = {"ok": None, "items": [], "skipped": True}

    # -- 导出往返 ---------------------------------------------------------
    if not options.skip_export:
        result["exports"] = export_roundtrip(client, material_id, entry["expected_pages"], work_dir)
        pptx = result["exports"]["pptx"]
        package = result["exports"]["project_package"]
        if not pptx.get("ok") or not pptx.get("page_match"):
            detail = pptx.get("error") or "页数 {}≠{}".format(pptx.get("slides"), entry["expected_pages"])
            result["issues"].append({"severity": "P0", "detail": f"PPTX 导出校验失败：{detail}"})
        if not package.get("ok"):
            result["issues"].append(
                {"severity": "P0", "detail": f"工程包往返失败：{package.get('error')}"}
            )
        if deck_id in OFFLINE_SHARE_SAMPLE and not options.skip_offline:
            result["offline_share"] = offline_and_share(client, material_id, work_dir)
            if not result["offline_share"]["offline_html"].get("ok"):
                result["issues"].append({"severity": "P0", "detail": "离线 HTML 导出失败"})
            if not result["offline_share"]["share"].get("ok"):
                result["issues"].append({"severity": "P0", "detail": "在线分享安全闭环失败"})
    else:
        result["exports"] = {"skipped": True}

    result["finished_at"] = now_iso()
    result["ok"] = not any(issue["severity"] == "P0" for issue in result["issues"])
    LOGGER.info("--- [%s] 完成：%s，耗时 %.1fs，问题 %d 条 ---", deck_id, "OK" if result["ok"] else "FAIL", total_elapsed, len(result["issues"]))
    return result


def load_state() -> dict[str, Any]:
    if STATE_PATH.is_file():
        try:
            return json.loads(STATE_PATH.read_text(encoding="utf-8"))
        except ValueError:
            pass
    return {}


def save_state(state: dict[str, Any]) -> None:
    STATE_PATH.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")


def load_results() -> dict[str, Any]:
    if RESULT_PATH.is_file():
        try:
            return json.loads(RESULT_PATH.read_text(encoding="utf-8"))
        except ValueError:
            pass
    return {"schema": "real-decks-eval/1", "stage1": {"decks": []}}


def cleanup_round(client: CloudClient, results: dict[str, Any]) -> int:
    show = {"S02", "S15", "B01"}
    retained = {deck["material_id"] for deck in results["stage1"]["decks"]
                if deck["id"] in show and deck.get("material_id")}

    def list_ids() -> list[str]:
        offset = 0
        ids = []
        while True:
            response = client.get("/api/v1/materials", params={"limit": 50, "offset": offset})
            response.raise_for_status()
            data = response.json()["data"]
            ids.extend(item.get("id") or item["material_id"] for item in data["items"])
            if not data["has_more"]:
                return ids
            offset += len(data["items"])

    before = set(list_ids())
    failures = {}
    for material_id in sorted(before - retained):
        response = client.delete(f"/api/v1/materials/{material_id}")
        if response.status_code not in (204, 404):
            failures[material_id] = response.status_code
    after = set(list_ids())
    results["cleanup"] = {"deleted": len(before - after), "retained": len(after & retained),
                          "remaining_temporary": len(after - retained), "failures": failures}
    RESULT_PATH.write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")
    LOGGER.info("清理本轮非展示材料 %d 份，保留 %d 份，残留 %d 份",
                len(before - after), len(after & retained), len(after - retained))
    return int(bool(after - retained))


def summarize(decks: list[dict[str, Any]], total_elapsed: float) -> dict[str, Any]:
    uploaded = [deck for deck in decks if deck.get("upload_ok")]
    parsed = [deck for deck in decks if deck.get("upload_parse_ok")]
    page_matches = [deck for deck in parsed if (deck.get("renders") or {}).get("page_match")]
    with_doc = [deck for deck in parsed if (deck.get("document") or {}).get("total_nodes") is not None]
    whole_zero = [deck for deck in with_doc if deck["document"].get("whole_group_count") == 0]
    pptx_ok = [deck for deck in decks if (deck.get("exports") or {}).get("pptx", {}).get("ok")]
    pptx_match = [deck for deck in decks if (deck.get("exports") or {}).get("pptx", {}).get("page_match")]
    package_ok = [deck for deck in decks if (deck.get("exports") or {}).get("project_package", {}).get("ok")]
    prepare_ok = [deck for deck in decks if (deck.get("prepare") or {}).get("ok") is True]
    total_original_pages = sum(deck.get("expected_pages") or 0 for deck in parsed)
    total_rendered_pages = sum(deck.get("rendered_pages") or 0 for deck in parsed)
    elapsed_values = [deck.get("total_elapsed_s") for deck in parsed if isinstance(deck.get("total_elapsed_s"), (int, float))]
    return {
        "decks_total": len(decks),
        "upload_ok": len(uploaded),
        "upload_success_rate": round(len(uploaded) / len(decks), 4) if decks else 0.0,
        "parse_render_ok": len(parsed),
        "parse_render_success_rate": round(len(parsed) / len(decks), 4) if decks else 0.0,
        "page_match_decks": len(page_matches),
        "page_integrity_rate": round(len(page_matches) / len(parsed), 4) if parsed else 0.0,
        "total_original_pages": total_original_pages,
        "total_rendered_pages": total_rendered_pages,
        "whole_group_zero_decks": len(whole_zero),
        "whole_group_zero_rate": round(len(whole_zero) / len(with_doc), 4) if with_doc else 0.0,
        "prepare_ok_decks": len(prepare_ok),
        "prepare_success_rate": round(len(prepare_ok) / len(parsed), 4) if parsed else 0.0,
        "pptx_export_ok": len(pptx_ok),
        "pptx_page_match": len(pptx_match),
        "project_package_ok": len(package_ok),
        "avg_total_elapsed_s": round(sum(elapsed_values) / len(elapsed_values), 2) if elapsed_values else None,
        "max_total_elapsed_s": round(max(elapsed_values), 2) if elapsed_values else None,
        "wall_elapsed_s": round(total_elapsed, 2),
        "p0_decks": sum(1 for deck in decks if any(issue["severity"] == "P0" for issue in deck.get("issues", []))),
        "p1_decks": sum(1 for deck in decks if any(issue["severity"] == "P1" for issue in deck.get("issues", []))),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="万象真实课件云端阶段一评测")
    parser.add_argument("--base-url", default=os.environ.get("EVAL_BASE_URL", "http://113.44.129.92:8080"))
    parser.add_argument("--only", default="", help="仅跑指定编号，逗号分隔，如 S01,S13,B01")
    parser.add_argument("--force", action="store_true", help="忽略断点，重新上传已完成的课件")
    parser.add_argument("--fresh", action="store_true", help="丢弃已有会话与断点，全新开始")
    parser.add_argument("--skip-prepare", action="store_true")
    parser.add_argument("--skip-export", action="store_true")
    parser.add_argument("--skip-offline", action="store_true")
    parser.add_argument("--cleanup", action="store_true", help="仅清理本轮独立会话内的非展示材料")
    options = parser.parse_args()

    setup_logging()
    if options.cleanup:
        state = load_state()
        results = load_results()
        session = state.get("session") or {}
        if (not state.get("isolated_eval_session") or not session.get("cookie_value")
                or results.get("session_id") != session.get("session_id")
                or state.get("base_url") != options.base_url.rstrip("/")
                or not (results.get("stage3") or {}).get("finished_at")):
            parser.error("清理要求与记录匹配的独立评测会话，且阶段三已经完成")
        client = CloudClient(options.base_url)
        client.ensure_session(state)
        if client.session_id != session["session_id"]:
            parser.error("原评测会话已过期")
        return cleanup_round(client, results)
    LOGGER.info("阶段一评测启动：%s", options.base_url)
    entries = deck_entries()
    if options.only:
        wanted = {item.strip().upper() for item in options.only.split(",") if item.strip()}
        entries = [entry for entry in entries if entry["id"].upper() in wanted]
        if not entries:
            LOGGER.error("没有匹配的课件编号：%s", options.only)
            return 2
    missing = [entry["filename"] for entry in entries if not entry["path"].is_file()]
    if missing:
        LOGGER.error("语料缺失：%s", missing)
        return 2

    state = {} if options.fresh else load_state()
    if state.get("base_url") and state.get("base_url") != options.base_url.rstrip("/"):
        LOGGER.warning("检测到不同环境的断点，忽略旧状态")
        state = {}
    client = CloudClient(options.base_url)
    client.ensure_session(state)
    state.update({"base_url": client.base_url, "session": client.session_state(), "updated_at": now_iso()})
    save_state(state)

    results = load_results()
    if options.fresh:
        for key in ("stage1", "stage2", "stage3", "cleanup", "session_id"):
            results.pop(key, None)
    results.setdefault("stage1", {"decks": []})
    if options.fresh:
        state["isolated_eval_session"] = True
        save_state(state)
    results["base_url"] = client.base_url
    results["stage1"].setdefault("decks", [])
    results["stage1"]["started_at"] = results["stage1"].get("started_at") or now_iso()
    work_dir = SCRIPT_DIR / ".work"
    work_dir.mkdir(exist_ok=True)
    by_id = {deck["id"]: deck for deck in results["stage1"]["decks"] if deck.get("id")}

    wall_started = time.monotonic()
    for index, entry in enumerate(entries, 1):
        deck_id = entry["id"]
        LOGGER.info("\n########## [%d/%d] %s ##########", index, len(entries), deck_id)
        existing = by_id.get(deck_id)
        if existing and not options.force and existing.get("upload_parse_ok") and existing.get("finished_at") and not existing.get("rerun_required"):
            LOGGER.info("断点命中：%s 已完成（material=%s），跳过", deck_id, existing.get("material_id"))
            continue
        try:
            result = evaluate_deck(client, entry, options, work_dir)
        except Exception as exc:  # noqa: BLE001 - 单份失败不得中断全量串行
            LOGGER.exception("[%s] 未预期异常", deck_id)
            result = {
                "id": deck_id,
                "filename": entry["filename"],
                "expected_pages": entry["expected_pages"],
                "upload_ok": False,
                "issues": [{"severity": "P0", "detail": f"评测脚本异常：{type(exc).__name__}: {exc}"}],
                "finished_at": now_iso(),
            }
        results["stage1"]["decks"] = [deck for deck in results["stage1"]["decks"] if deck.get("id") != deck_id]
        results["stage1"]["decks"].append(result)
        results["stage1"]["decks"].sort(key=lambda deck: deck["id"])
        by_id[deck_id] = result
        results["stage1"]["summary"] = summarize(results["stage1"]["decks"], time.monotonic() - wall_started)
        results["stage1"]["updated_at"] = now_iso()
        RESULT_PATH.write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")
        state["updated_at"] = now_iso()
        save_state(state)
        if index < len(entries):
            time.sleep(1.5)

    results["stage1"]["finished_at"] = now_iso()
    results["stage1"]["summary"] = summarize(results["stage1"]["decks"], time.monotonic() - wall_started)
    results["session_id"] = client.session_id
    RESULT_PATH.write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")
    summary = results["stage1"]["summary"]
    LOGGER.info("\n================ 阶段一小结 ================")
    for key, value in summary.items():
        LOGGER.info("  %s: %s", key, value)
    LOGGER.info("结果文件：%s", RESULT_PATH)
    return 0 if summary["p0_decks"] == 0 else 1


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.exit(main())
