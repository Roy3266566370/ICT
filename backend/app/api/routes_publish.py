"""发布与只读交付端点（P2-10 / P2-11）。

背景：
    整改判定第 3 条指出"没有发布、没有分享链接、没有学生端入口"。本模块补齐这条断链：

    - ``POST   /api/v1/materials/{material_id}/publish``  生成不可枚举的 ``share_id``，
      并把**当前**的 ``regions + ispecs + 页图清单`` 冻结进 ``shares.snapshot_json``。
    - ``GET    /api/v1/p/{share_id}``                     公开读取发布快照（无需会话）。
    - ``GET    /api/v1/p/{share_id}/pages/{page_no}``     公开只读页图（只认快照里的文件名）。
    - ``DELETE /api/v1/materials/{material_id}/publish``  撤销该材料的全部活链接。
    - ``POST   /api/v1/materials/{material_id}/export-html`` 单文件静态 HTML（断网可开）。

为什么公开端点有两套路径：
    浏览器里 ``/p/<share_id>`` 是**前端路由**（学生入口，见 ``frontend/src/routes.tsx``）；
    而 XHR 必须打到 ``/api/v1/p/<share_id>``，否则生产环境的前端静态托管
    （``try_files ... /index.html``）会把 JSON 请求也回成 ``index.html``。
    因此：``/api/v1/p/...`` 是前端实际使用的主路径，``/p/...`` 是同一处理函数的公开别名
    （方便直接调用后端验收，也让任务书里的 ``GET /p/{share_id}`` 字面成立）。

安全边界（硬要求）：
    1. 公开响应**只**包含教学内容：标题、页图、区域、iSpec；绝不含 ``session_id``、
       ``material_id``、教师邮箱、文件系统路径、``source_filename``。
    2. 页图不把 ``data/renders`` 暴露成静态目录：文件名来自快照，且必须在
       ``pages_dir(material_id)``（或课程材料的只读 ``fixtures/pages``）之内，
       经过 ``PAGE_IMAGE_PATTERN`` 白名单二次校验。
    3. ``share_id`` 用 ``secrets.token_urlsafe(12)``（96 bit），不可预测、不可枚举。
    4. 已撤销 / 不存在 / 材料已过期一律 404 ``SESSION_EXPIRED``/"资源不可用"
       （沿用既有 8 个错误码，不新增）。

快照化范围：
    ``regions``（已合并准备页确认的参数，但去掉覆盖元数据）、``ispecs``（由知识对象文档
    合成的只读规格）、``pages``（页号 + 页图文件名）、``title / page_count``。
    教师之后修改材料、重新识别或再次确认参数，都不会改变已发布链接的内容。
"""

from __future__ import annotations

import hashlib
import json
import logging
import re
import time
import secrets
from collections.abc import Mapping
from copy import deepcopy
from types import SimpleNamespace
from uuid import uuid4
import shutil

from ..plaza_seeds import official_deck
from .routes_auth import require_auth_session
from .routes_plaza import ListingOptions, list_share, lock_fork, unlist_shares
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Query, Request
from pydantic import BaseModel, ConfigDict
from fastapi.responses import FileResponse, JSONResponse, Response
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..db.models import KnowledgeObjectRecord, MaterialRecord, PageRecord, ShareRecord
from ..render import (
    PAGE_IMAGE_PATTERN,
    existing_page_images,
    pages_dir, render_dir,
    read_render_manifest,
)
from ..documents.store import read_document
from ..ppt_ai.learning_types import LearningPublishSelection
from ..schemas.common import is_expired, iso_after, to_iso, utc_now
from ..schemas.errors import resource_unavailable,missing_field
from ..settings import FIXTURE_PAGES_DIR, UPLOAD_DIR, get_settings
from . import API_PREFIX, DBDep, WriteDep, ok, owned_material
from .routes_regions import COURSEWARE_MATERIAL_ID, material_regions_for_publish

logger = logging.getLogger(__name__)

router = APIRouter(tags=["publish"])

#: 公开分享的 API 前缀（前端 XHR 使用；与前端路由 ``/p/:shareId`` 区分开）。
PUBLIC_API_PREFIX = f"{API_PREFIX}/p"
#: 公开分享的裸路径别名（任务书字面要求 ``GET /p/{share_id}``）。
PUBLIC_ALIAS_PREFIX = "/p"
#: 快照结构版本；写入 ``snapshot_json.schema_version``。
SNAPSHOT_SCHEMA_VERSION = "share_snapshot_v1"
#: 导出 HTML 的固定下载名（不含材料 id / 标题，避免把教师侧标识写进文件名）。
EXPORT_FILENAME = "xiangsheng-export.html"
#: 页图响应缓存时间（秒）；URL 含 share_id，天然按分享隔离。
PAGE_CACHE_SECONDS = 600
#: 公开响应里允许出现的区域字段白名单（其余字段是教师侧确认元数据）。
SAFE_REGION_FIELDS: tuple[str, ...] = (
    "region_id",
    "page",
    "bbox",
    "coordinate_system",
    "script_id",
    "status",
    "original_params",
    "linked_texts",
    "assets",
    "notes",
)
#: iSpec 里可直接调节的标量类型。
SCALAR_PARAMETER_TYPES: frozenset[str] = frozenset({"integer", "decimal", "number"})


# ---------------------------------------------------------------------------
# 基础工具
# ---------------------------------------------------------------------------


def new_share_id() -> str:
    """生成 96 bit 的 URL-safe 分享标识（16 字符，不可预测、不可枚举）。"""

    return secrets.token_urlsafe(12)


def _page_no(file_name: str) -> int | None:
    """从 ``sNN.png`` / ``sNN_erased.png`` 中取页码；非法文件名返回 ``None``。"""

    match = PAGE_IMAGE_PATTERN.match(Path(file_name).name)
    if match is None:
        return None
    try:
        return int(match.group("page_no"))
    except (TypeError, ValueError):
        return None


def _is_erased(file_name: str) -> bool:
    return Path(file_name).name.endswith("_erased.png")


def _page_search_dirs(material_id: str) -> list[Path]:
    """页图只允许来自该材料的渲染产物目录；课程材料额外允许只读夹具目录。"""

    directories = [pages_dir(material_id)]
    if material_id == COURSEWARE_MATERIAL_ID:
        directories.append(FIXTURE_PAGES_DIR)
    return directories


def _find_page_file(material_id: str, file_name: str) -> Path | None:
    """在允许的目录内定位页图（白名单文件名 + 目录内二次校验）。"""

    name = Path(str(file_name)).name
    if PAGE_IMAGE_PATTERN.match(name) is None:
        return None
    for directory in _page_search_dirs(material_id):
        base = directory.resolve()
        target = (base / name).resolve()
        try:
            target.relative_to(base)
        except ValueError:
            # 即使文件名被篡改成 ``../x.png``，也不能越出产物目录。
            continue
        if target.is_file():
            return target
    return None


def _collect_pages(material_id: str, page_count: int) -> list[dict[str, Any]]:
    """收集该材料**当前**可公开的页图清单（只存文件名，不存路径）。

    来源顺序：``render.json`` → 扫描 ``data/renders/<id>/pages`` → 课程材料只读夹具
    ``fixtures/pages``。每个文件名都必须真实存在，避免发布出"占位链接"。
    """

    images: dict[int, str] = {}
    erased: dict[int, str] = {}

    manifest = read_render_manifest(material_id)
    if isinstance(manifest, Mapping):
        for entry in manifest.get("pages") or []:
            if not isinstance(entry, Mapping):
                continue
            file_name = Path(str(entry.get("file") or "")).name
            page_no = _page_no(file_name)
            if page_no is None or _is_erased(file_name):
                continue
            if _find_page_file(material_id, file_name) is None:
                continue
            images.setdefault(page_no, file_name)
            raw_erased = entry.get("erased_file")
            if isinstance(raw_erased, str) and raw_erased:
                erased_name = Path(raw_erased).name
                if (
                    _page_no(erased_name) == page_no
                    and _is_erased(erased_name)
                    and _find_page_file(material_id, erased_name) is not None
                ):
                    erased[page_no] = erased_name

    if not images:
        # ``render.json`` 缺失时直接扫描产物目录；擦除底图同样要登记，
        # 否则分享页无法切换到"原页已擦除"的交互底图。
        for path in existing_page_images(material_id):
            page_no = _page_no(path.name)
            if page_no is None:
                continue
            if _is_erased(path.name):
                erased.setdefault(page_no, path.name)
            else:
                images[page_no] = path.name

    if not images and material_id == COURSEWARE_MATERIAL_ID and FIXTURE_PAGES_DIR.is_dir():
        for path in sorted(FIXTURE_PAGES_DIR.glob("s*.png")):
            page_no = _page_no(path.name)
            if page_no is None:
                continue
            if _is_erased(path.name):
                erased.setdefault(page_no, path.name)
            else:
                images[page_no] = path.name

    limit = max(1, page_count) if page_count > 0 else 0
    items: list[dict[str, Any]] = []
    for page_no in sorted(images):
        if limit > 0 and page_no > limit:
            continue
        items.append(
            {
                "page_no": page_no,
                "image": images[page_no],
                "erased_image": erased.get(page_no),
            }
        )
    return items


# ---------------------------------------------------------------------------
# 快照：区域
# ---------------------------------------------------------------------------


def _safe_region(region: Mapping[str, Any]) -> dict[str, Any]:
    """区域 → 快照形状：白名单裁剪，去掉教师侧确认元数据与材料标识。"""

    safe: dict[str, Any] = {}
    for key in SAFE_REGION_FIELDS:
        if key in region:
            safe[key] = region[key]
    assets = region.get("assets")
    if isinstance(assets, Mapping):
        safe["assets"] = {
            "page_image": Path(str(assets.get("page_image") or "")).name,
            "erased_image": Path(str(assets.get("erased_image") or "")).name,
        }
    # ``linked_texts`` 里只保留前端渲染所需字段（不允许透传额外字段）。
    raw_texts = region.get("linked_texts")
    if isinstance(raw_texts, list):
        texts: list[dict[str, Any]] = []
        for item in raw_texts:
            if not isinstance(item, Mapping):
                continue
            texts.append(
                {
                    "element_id": item.get("element_id"),
                    "bbox": item.get("bbox"),
                    "template": item.get("template"),
                    "kind": item.get("kind"),
                }
            )
        safe["linked_texts"] = texts
    return safe


# ---------------------------------------------------------------------------
# 快照：iSpec（由知识对象文档合成）
# ---------------------------------------------------------------------------


def _safe_key(raw: Any, fallback: str) -> str:
    """把任意 id 归一成 ``[A-Za-z0-9_]``，避免 iSpec 变量名无法被模板引用。"""

    text = str(raw or "").strip()
    key = re.sub(r"[^A-Za-z0-9_]", "_", text)[:48].strip("_")
    return key or fallback


def _number_or_none(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if value != value or value in (float("inf"), float("-inf")):  # NaN / inf
        return None
    return float(value)


def _matrix_values(value: Any) -> list[float] | None:
    """``[[a,b],[c,d]]`` → 4 个标量；形状不符返回 ``None``。"""

    if not isinstance(value, (list, tuple)) or len(value) != 2:
        return None
    values: list[float] = []
    for row in value:
        if not isinstance(row, (list, tuple)) or len(row) != 2:
            return None
        for item in row:
            number = _number_or_none(item)
            if number is None:
                return None
            values.append(number)
    return values


def _ispec_source(document: Mapping[str, Any], parameter: Mapping[str, Any]) -> dict[str, Any]:
    """参数来源：优先按 ``source_ref_ids`` 找到真实页码与原文摘录。

    不伪造来源：找不到时用对象标题占位，并标为 ``inferred``（"系统推断"而非"原文提取"）。
    """

    title = str(document.get("title") or "对象参数")[:160]
    refs = document.get("source_refs")
    by_id: dict[Any, Mapping[str, Any]] = {}
    if isinstance(refs, list):
        for ref in refs:
            if isinstance(ref, Mapping) and ref.get("id") is not None:
                by_id[ref.get("id")] = ref

    raw_ids = parameter.get("source_ref_ids")
    if isinstance(raw_ids, list):
        for ref_id in raw_ids:
            ref = by_id.get(ref_id)
            if not isinstance(ref, Mapping):
                continue
            page = ref.get("page")
            excerpt = ref.get("excerpt")
            provenance = ref.get("provenance")
            status = (
                "confirmed"
                if provenance == "user_confirmed"
                else "original"
                if provenance == "original"
                else "manual_demo"
                if provenance == "manual_demo"
                else "inferred"
            )
            return {
                "page": page if isinstance(page, int) and page > 0 else 1,
                "element_id": ref.get("element_id")
                if isinstance(ref.get("element_id"), str)
                else None,
                "bbox": None,
                "status": status,
                "excerpt": str(excerpt)[:160] if isinstance(excerpt, str) and excerpt else title,
            }
    return {
        "page": 1,
        "element_id": None,
        "bbox": None,
        "status": "inferred",
        "excerpt": title,
    }


def _scalar_ispec_parameter(
    parameter: Mapping[str, Any],
    identifier: str,
    label: str,
    default: Any,
    *,
    document: Mapping[str, Any],
) -> dict[str, Any] | None:
    """标量参数 → iSpec ``SpecParameter``；布尔/枚举/文本都按可编辑控件处理。"""

    raw_type = str(parameter.get("type") or "")
    if isinstance(default, bool):
        kind = "boolean"
    elif raw_type == "integer" and _number_or_none(default) is not None:
        kind = "integer"
        default = int(round(float(default)))
    elif _number_or_none(default) is not None and (
        raw_type in SCALAR_PARAMETER_TYPES or raw_type == ""
    ):
        kind = "number"
    elif isinstance(default, str):
        kind = "string"
    else:
        return None

    payload: dict[str, Any] = {
        "id": identifier,
        "label": label,
        "type": kind,
        "unit": str(parameter.get("unit") or ""),
        "default": default,
        "source": _ispec_source(document, parameter),
    }
    if kind in ("number", "integer"):
        raw_range = parameter.get("range")
        if isinstance(raw_range, Mapping):
            minimum = _number_or_none(raw_range.get("min"))
            maximum = _number_or_none(raw_range.get("max"))
            step = _number_or_none(raw_range.get("step"))
            if minimum is not None:
                payload["min"] = minimum
            if maximum is not None:
                payload["max"] = maximum
            if step is not None and step > 0:
                payload["step"] = step
    return payload


MATRIX_SLOTS: tuple[tuple[str, int], ...] = (("a11", 0), ("a12", 1), ("a21", 2), ("a22", 3))


def document_to_ispec(
    document: Mapping[str, Any], index: int
) -> dict[str, Any]:
    """知识对象文档 → 只读 iSpec（``spec_version=1.0``）。

    仓库当前没有独立的 iSpec 产物；这里从 ``C-KO@1`` 的 ``parameters`` 合成：

    - 标量参数原样映射（number/integer/boolean/string）；
    - ``matrix2`` 展开成 ``a11/a12/a21/a22`` 四个可拖参数（学生能直接调矩阵）；
    - ``vector2`` / ``force_list`` / ``graph`` 等结构化参数不伪造标量，交给原页交互；
    - 生成 ``table``（当前参数）与 ``text``（参数摘要）两个视图。

    不做任何"结论计算"（如 det/特征值）——没有原文证据的派生量不写进分享产物。
    """

    title = str(document.get("title") or "")[:120]
    raw_params = document.get("parameters")
    parameters: list[dict[str, Any]] = []
    text_lines: list[str] = []
    used_ids: set[str] = set()

    def unique(identifier: str) -> str:
        candidate = identifier
        counter = 2
        while candidate in used_ids:
            candidate = f"{identifier}_{counter}"
            counter += 1
        used_ids.add(candidate)
        return candidate

    if isinstance(raw_params, list):
        for raw in raw_params:
            if not isinstance(raw, Mapping):
                continue
            name = str(raw.get("name") or raw.get("id") or "参数")[:60]
            base_id = _safe_key(raw.get("id"), "param")

            matrix = _matrix_values(raw.get("value"))
            if matrix is not None and raw.get("type") == "matrix2":
                keys: list[str] = []
                # 展开后的每个元素是标量：把 type 改成 number，避免矩阵类型被再次拒绝。
                scalar_raw = dict(raw)
                scalar_raw["type"] = "number"
                for suffix, position in MATRIX_SLOTS:
                    identifier = unique(f"{base_id}_{suffix}")
                    keys.append(identifier)
                    payload = _scalar_ispec_parameter(
                        scalar_raw,
                        identifier,
                        f"{name} · {suffix}",
                        matrix[position],
                        document=document,
                    )
                    if payload is not None:
                        parameters.append(payload)
                if len(keys) == 4:
                    text_lines.append(
                        "%s = [[{{%s}}, {{%s}}], [{{%s}}, {{%s}}]]"
                        % (name, keys[0], keys[1], keys[2], keys[3])
                    )
                continue

            identifier = unique(base_id)
            payload = _scalar_ispec_parameter(
                raw,
                identifier,
                name,
                raw.get("value"),
                document=document,
            )
            if payload is None:
                used_ids.discard(identifier)
                continue
            parameters.append(payload)
            text_lines.append("%s = {{%s}}" % (name, identifier))

    views: list[dict[str, Any]] = []
    if parameters:
        views.append(
            {
                "type": "table",
                "columns": [str(item["id"]) for item in parameters],
                "title": "当前参数",
            }
        )
        views.append(
            {
                "type": "text",
                "template": "\n".join(text_lines),
                "title": "参数摘要",
            }
        )
    else:
        views.append(
            {
                "type": "text",
                "template": "该对象没有可离线调节的标量参数；请在原始页面中查看。",
                "title": "说明",
            }
        )

    spec: dict[str, Any] = {
        "spec_version": "1.0",
        "object_id": f"spec_{index}",
        "kind": "parametric",
        "parameters": parameters,
        "views": views,
        "notes": "由万象对象文档合成的只读规格，仅用于分享与离线导出。",
    }
    if title:
        spec["title"] = title
    return spec


def _build_ispecs(db: Session, material_id: str) -> list[dict[str, Any]]:
    """读取材料的知识对象，逐个合成 iSpec；对象文档异常时跳过并告警。"""

    from .routes_jobs import read_ispec_payload
    from ..ispec.persistence import load_values
    from ..ispec.validator import validate_ispec
    from copy import deepcopy

    parsed = (read_ispec_payload(material_id) or {}).get("ispecs", [])
    specs = [deepcopy(spec) for spec in parsed if isinstance(spec, dict) and not validate_ispec(spec)]
    if specs:
        saved = load_values(material_id)
        for spec in specs:
            values = saved.get(spec["object_id"], {}).get("values", {})
            for parameter in spec.get("parameters", []):
                if parameter["id"] in values:
                    parameter["default"] = values[parameter["id"]]
        return specs
    rows = db.scalars(
        select(KnowledgeObjectRecord)
        .where(KnowledgeObjectRecord.material_id == material_id)
        .order_by(KnowledgeObjectRecord.created_at.asc())
    ).all()
    specs: list[dict[str, Any]] = []
    for index, row in enumerate(rows, start=1):
        document = row.document
        if not isinstance(document, Mapping):
            logger.warning("材料 %s 的对象 %s 文档不是对象，已跳过分享合成", material_id, row.id)
            continue
        specs.append(document_to_ispec(document, index))
    return specs


# ---------------------------------------------------------------------------
# 快照构建与公开投影
# ---------------------------------------------------------------------------


def build_snapshot(
    db: Session,
    material: MaterialRecord,
    selection: LearningPublishSelection | None = None,
    *,
    allow_stale_bundle: bool = False,
) -> dict[str, Any]:
    """把材料**当前**状态冻结成发布快照（不含任何教师侧标识）。

    可选 ``selection`` 显式选择课件基准/练习/仅原稿；旧调用无请求体时保持兼容。
    """

    regions, region_page_count = material_regions_for_publish(
        material.id, material.page_count
    )
    pages = _collect_pages(material.id, max(region_page_count, material.page_count))
    from ..documents.presentation import apply_document_specs,freeze_document
    ispecs = apply_document_specs(material.id,_build_ispecs(db, material.id))
    from .routes_jobs import read_ispec_payload
    spec_payload = read_ispec_payload(material.id) or {}
    layouts = spec_payload.get("page_layouts", [])
    by_no = {item.get("page_no"): item for item in layouts}
    parsed_titles = dict(db.execute(
        select(PageRecord.page_no, PageRecord.title).where(PageRecord.material_id == material.id)
    ).all())
    existing = {page['page_no'] for page in pages}
    for page_no in by_no:
        if page_no not in existing:
            pages.append({'page_no': page_no, 'image': None, 'erased_image': None})
    for page in pages:
        layout = by_no.get(page["page_no"], {})
        page["width"] = layout.get("width") or 12192000
        page["height"] = layout.get("height") or 6858000
        page["elements"] = layout.get("elements", [])
        page["title"] = layout.get("title") or parsed_titles.get(page["page_no"])
    # 旧版 PPT AI 全局 bundle 规划链路已归档；发布只保留已有分叉快照投影与自由编辑场景。
    _ = (selection, allow_stale_bundle)
    ppt_ai_snapshot: dict[str, Any] | None = None
    if (read_document(material.id) or {}).get("revision") == 0:
        ppt_ai_snapshot = spec_payload.get("forked_ppt_ai")
    try:scene_document=freeze_document(material.id)
    except (ValueError,OSError) as error:raise missing_field(str(error)) from error
    edited={p['page_no']:p for p in (scene_document or {}).get('pages',[])}
    for number,scene in edited.items():
        if not any(p['page_no']==number for p in pages):pages.append({'page_no':number,'width':scene['width']*12700,'height':scene['height']*12700})
    for page in pages:
        if page['page_no'] in edited:
            scene=edited[page['page_no']]
            # An edited page is delivered exclusively through its current scene.
            source_page = scene.get('source_page_no', page['page_no'])
            scene_title = next((node['text'][:80] for node in scene['nodes']
                                if node.get('type') == 'text' and node.get('text', '').strip()), None)
            page.update(image=None, erased_image=None, elements=[],
                        title=parsed_titles.get(source_page) or page.get('title') or scene_title)
    regions=[r for r in regions if r.get('page') not in edited]
    order=(scene_document or {}).get('page_order')
    if order:
        pages_by_no={page['page_no']:page for page in pages}
        pages=[pages_by_no.get(n,{'page_no':n,'image':None,'erased_image':None}) for n in order]
        regions=[region for region in regions if region.get('page') in pages_by_no and region.get('page') in order]
        page_count=len(order)
    else:
        pages.sort(key=lambda page: page['page_no'])
        page_count=max(1,material.page_count,region_page_count,*(item["page_no"] for item in pages))

    return {
        "schema_version": SNAPSHOT_SCHEMA_VERSION,
        "published_at": to_iso(utc_now()),
        "title": material.title,
        "page_count": page_count,
        "regions": [_safe_region(region) for region in regions],
        "ispecs": ispecs,
        "pages": pages,
        "scene_document": scene_document,
        "source_pptx_sha256": _source_pptx_hash(material.id),
        "ppt_ai": ppt_ai_snapshot,
    }


def _source_pptx_hash(material_id: str) -> str:
    path = UPLOAD_DIR / material_id / "original.pptx"
    if not path.is_file():
        return ""
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _page_url(share_id: str, page_no: int, *, erased: bool = False) -> str:
    suffix = "?variant=erased" if erased else ""
    return f"{PUBLIC_API_PREFIX}/{share_id}/pages/{page_no}{suffix}"


def public_payload(share: ShareRecord | SimpleNamespace) -> dict[str, Any]:
    """快照 + 公开页图 URL（学生端只读形状）。

    区域里的 ``assets`` 被替换为公开端点 URL，前端可以直接交给 ``PageCanvas``；
    除此之外不追加任何内部字段（material_id / session_id / 路径都不出现）。
    """

    snapshot = share.snapshot_json if isinstance(share.snapshot_json, Mapping) else {}
    raw_pages = snapshot.get("pages")
    page_items = [item for item in raw_pages if isinstance(item, Mapping)] if isinstance(raw_pages, list) else []

    by_page: dict[int, Mapping[str, Any]] = {}
    pages: list[dict[str, Any]] = []
    for item in page_items:
        page_no = item.get("page_no")
        if not isinstance(page_no, int):
            continue
        by_page[page_no] = item
        erased = item.get("erased_image")
        pages.append(
            {
                "page_no": page_no,
                "image_url": _page_url(share.share_id, page_no) if item.get('image') else None,
                "title": item.get("title") if isinstance(item.get("title"), str) else None,
                "width": item.get("width", 12192000),
                "height": item.get("height", 6858000),
                "elements": item.get("elements", []),
                "erased_image_url": (
                    _page_url(share.share_id, page_no, erased=True)
                    if isinstance(erased, str) and erased
                    else None
                ),
            }
        )

    raw_regions = snapshot.get("regions")
    regions: list[dict[str, Any]] = []
    if isinstance(raw_regions, list):
        for raw in raw_regions:
            if not isinstance(raw, Mapping):
                continue
            # 纵深防御：即使 snapshot_json 被篡改/旧版本写入，公开投影仍只输出白名单字段。
            region = _safe_region(raw)
            page_no = region.get("page")
            page_item = by_page.get(page_no) if isinstance(page_no, int) else None
            region["assets"] = {
                "page_image": _page_url(share.share_id, page_no)
                if page_item is not None and isinstance(page_no, int)
                else "",
                "erased_image": _page_url(share.share_id, page_no, erased=True)
                if page_item is not None
                and isinstance(page_item.get("erased_image"), str)
                and page_item.get("erased_image")
                and isinstance(page_no, int)
                else "",
            }
            regions.append(region)

    ispecs = snapshot.get("ispecs")
    from ..documents.presentation import public_document
    return {
        "scene_document": public_document(snapshot.get('scene_document')),
        "ppt_ai": snapshot.get('ppt_ai'),
        "schema_version": snapshot.get("schema_version", SNAPSHOT_SCHEMA_VERSION),
        "published_at": snapshot.get("published_at"),
        "title": snapshot.get("title", ""),
        "page_count": snapshot.get("page_count", 1),
        "pages": pages,
        "regions": regions,
        "ispecs": list(ispecs) if isinstance(ispecs, list) else [],
    }


def load_shared(db: Session, share_id: str) -> tuple[ShareRecord, MaterialRecord]:
    """按 ``share_id`` 取活链接；不存在 / 已撤销 / 材料已过期一律 404。"""

    share = db.get(ShareRecord, share_id)
    if share is None or share.revoked_at is not None:
        raise resource_unavailable()
    material = db.get(MaterialRecord, share.material_id)
    if material is None or is_expired(material.expires_at):
        raise resource_unavailable()
    return share, material


class PlazaPublishBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    plaza: ListingOptions


def deck_listing_cover(snapshot):
    scene = snapshot.get("scene_document") or {}
    theme = scene.get("theme") or {}
    cover = {"page_count": snapshot["page_count"], "theme_id": theme.get("id")}
    if snapshot.get("pages") and snapshot["pages"][0].get("image"):
        cover["page_no"] = snapshot["pages"][0]["page_no"]
    if snapshot.get("forked_from_share"):
        cover["origin"] = snapshot["forked_from_share"]
    return cover


def _snapshot_page_file(share, material_id, filename):
    if not share.snapshot_json.get("frozen_page_images"):
        return _find_page_file(material_id, filename)
    if not isinstance(filename, str) or not PAGE_IMAGE_PATTERN.fullmatch(filename):
        return None
    path = render_dir(material_id) / "shares" / share.share_id / filename
    return path if path.is_file() else None


@router.post(f"{PUBLIC_API_PREFIX}/{{share_id}}/fork", status_code=201)
def fork_deck(share_id: str, request: Request, ctx: WriteDep, db: DBDep) -> JSONResponse:
    from ..documents.layers import rendered_document, has_rendered_pages
    from ..documents.native_deck import create_native_deck
    from ..documents.presentation import public_document
    from ..documents.store import document_root, write_document
    from .routes_jobs import ispec_path, write_ispec_payload

    seed = official_deck(share_id)
    if seed:
        share = material = None
        snapshot = {"title": seed["title"], "scene_document": seed, "page_count": len(seed["pages"]),
                    "pages": [{"page_no": page["page_no"]} for page in seed["pages"]]}
    else:
        share, material = load_shared(db, share_id)
        snapshot = share.snapshot_json
    lock_fork(db, share_id)
    if share is not None:
        db.refresh(share, with_for_update=True)
        if share.revoked_at is not None:
            raise resource_unavailable()
    title = f"{snapshot['title']} · 改造"[:255]
    material_id = f"mat_{uuid4().hex}"
    now = utc_now()
    try:
        projected = {}
        for page in snapshot.get("pages", []):
            for key in ("image", "erased_image"):
                if material and page.get(key):
                    source = _snapshot_page_file(share, material.id, page[key])
                    if source is None:
                        raise resource_unavailable(reason="发布快照的页图已不可用")
                    pages_dir(material_id).mkdir(parents=True, exist_ok=True)
                    shutil.copyfile(source, pages_dir(material_id) / source.name)
            projected[page["page_no"]] = {key: value for key, value in page.items()
                                          if key not in ("image", "erased_image")}
        rendered = rendered_document(material_id, title) if has_rendered_pages(material_id) else None
        scene = public_document(snapshot.get("scene_document"))
        scene_pages = {page["page_no"]: page for page in (scene or {}).get("pages", [])}
        rendered_pages = {page["page_no"]: page for page in (rendered or {}).get("pages", [])}
        count = snapshot["page_count"]
        order = (scene or {}).get("page_order")
        if not order:
            order = list(projected) if len(projected) == count else list(range(1, count + 1))
        document = create_native_deck(title, "16:9", "blank", None)
        if scene and scene.get("theme"):
            document["theme"] = scene["theme"]
        pages = []
        for number in order:
            if number in scene_pages:
                page = deepcopy(scene_pages[number])
                page.update(id=f"p_{number}", source_page_no=None, modified=True)
                for node in page["nodes"]:
                    node.setdefault("text", "")
                    node.setdefault("paragraphs", [])
                pages.append(page)
            elif number in rendered_pages:
                pages.append(rendered_pages[number])
            else:
                stub = deepcopy(document["pages"][0])
                stub.update(page_no=number, id=f"p_{number}", modified=False)
                pages.append(stub)
        document.update(pages=pages, applied_operations=[])
        db.add(MaterialRecord(id=material_id, session_id=ctx.session_id, title=title,
                            status="ready", page_count=len(pages), created_at=to_iso(now),
                            expires_at=iso_after(get_settings().material_retention_hours, base=now)))
        db.flush()
        for number in order:
            db.add(PageRecord(id=f"pag_{uuid4().hex}", material_id=material_id, page_no=number,
                              title=(projected.get(number, {}).get("title") or "")[:255]))
        write_document(material_id, document)
        write_ispec_payload(material_id, {"ispecs": snapshot.get("ispecs", []),
                                          "page_layouts": list(projected.values()),
                                          "forked_ppt_ai": snapshot.get("ppt_ai")})
        folder = render_dir(material_id)
        folder.mkdir(parents=True, exist_ok=True)
        (folder / "regions.json").write_text(json.dumps(snapshot.get("regions", []), ensure_ascii=False), encoding="utf-8")
        (folder / "plaza-origin.txt").write_text(share_id, encoding="utf-8")
        db.commit()
    except Exception:
        db.rollback()
        shutil.rmtree(document_root(material_id).parent, ignore_errors=True)
        shutil.rmtree(render_dir(material_id), ignore_errors=True)
        ispec_path(material_id).unlink(missing_ok=True)
        raise
    return ok(request, {"material_id": material_id, "forked_from_share": share_id}, 201)


def create_public_share_record(
    db: Session,
    material: MaterialRecord,
    *,
    session_id: str,
    allow_stale_bundle: bool = False,
) -> ShareRecord:
    """为当前材料自动生成一条公开只读分享记录（供 PPTX 导出互动链接使用，不上架广场）。"""
    snapshot = build_snapshot(db, material, allow_stale_bundle=allow_stale_bundle)
    origin = render_dir(material.id) / "plaza-origin.txt"
    if origin.is_file():
        snapshot["forked_from_share"] = origin.read_text(encoding="utf-8")
    share_id = new_share_id()
    share = ShareRecord(
        share_id=share_id,
        material_id=material.id,
        session_id=session_id,
        created_at=to_iso(utc_now()),
        revoked_at=None,
        snapshot_json=snapshot,
    )
    db.add(share)
    frozen = render_dir(material.id) / "shares" / share_id
    try:
        for page in snapshot["pages"]:
            for key in ("image", "erased_image"):
                source = _find_page_file(material.id, page[key]) if page.get(key) else None
                if source:
                    frozen.mkdir(parents=True, exist_ok=True)
                    shutil.copyfile(source, frozen / source.name)
        snapshot["frozen_page_images"] = True
        db.commit()
    except Exception:
        db.rollback()
        shutil.rmtree(frozen, ignore_errors=True)
        raise
    return share


# ---------------------------------------------------------------------------
# 发布端点
# ---------------------------------------------------------------------------


@router.post(
    f"{API_PREFIX}/materials/{{material_id}}/publish",
    status_code=201,
    summary="发布材料并生成只读分享链接",
)
def publish_material(
    material_id: str,
    request: Request,
    ctx: WriteDep,
    db: DBDep,
    body: LearningPublishSelection | PlazaPublishBody | None = None,
) -> JSONResponse:
    """冻结当前材料状态并返回 ``share_id`` / ``share_url``。

    每次发布都新建一条 ``shares`` 记录：旧链接仍指向旧快照，直到被
    ``DELETE /materials/{id}/publish`` 统一撤销。这让"发布"成为显式的快照动作，
    而不是对实时材料的透明代理。
    """

    material = owned_material(db, ctx, material_id)
    plaza = body.plaza if isinstance(body, PlazaPublishBody) else None
    auth = require_auth_session(request, db) if plaza else None
    started = time.monotonic()
    snapshot = build_snapshot(db, material, body if isinstance(body, LearningPublishSelection) else None)
    origin = render_dir(material_id) / "plaza-origin.txt"
    if origin.is_file():
        snapshot["forked_from_share"] = origin.read_text(encoding="utf-8")
    elapsed = time.monotonic() - started
    share_id = new_share_id()
    share = ShareRecord(share_id=share_id, material_id=material.id, session_id=ctx.session_id,
                        created_at=to_iso(utc_now()), revoked_at=None, snapshot_json=snapshot)
    db.add(share)
    entry = list_share(db, "deck", share, auth.user_id, plaza, title=material.title,
                       cover=deck_listing_cover(snapshot), snapshot=snapshot) if auth else None
    frozen = render_dir(material.id) / "shares" / share_id
    try:
        for page in snapshot["pages"]:
            for key in ("image", "erased_image"):
                source = _find_page_file(material.id, page[key]) if page.get(key) else None
                if source:
                    frozen.mkdir(parents=True, exist_ok=True)
                    shutil.copyfile(source, frozen / source.name)
        snapshot["frozen_page_images"] = True
        db.commit()
    except Exception:
        db.rollback()
        shutil.rmtree(frozen, ignore_errors=True)
        raise
    logger.info(
        "会话 %s 发布材料 %s → share=%s（区域 %d，对象 %d，页图 %d，快照 %.2fs）",
        ctx.session_id,
        material.id,
        share_id,
        len(snapshot["regions"]),
        len(snapshot["ispecs"]),
        len(snapshot["pages"]),
        elapsed,
    )
    return ok(
        request,
        {"share_id": share_id, "share_url": f"{PUBLIC_ALIAS_PREFIX}/{share_id}",
         **({"plaza_item_id": entry.id} if entry else {})},
        status_code=201,
    )


@router.delete(
    f"{API_PREFIX}/materials/{{material_id}}/publish",
    summary="撤销该材料的全部分享链接",
)
def revoke_material_shares(
    material_id: str, request: Request, ctx: WriteDep, db: DBDep
) -> JSONResponse:
    """把该材料所有未撤销的分享写 ``revoked_at``（幂等；重复调用返回 0）。"""

    material = db.get(MaterialRecord, material_id)
    if material is None:
        raise resource_unavailable()
    authorized = material.session_id == ctx.session_id
    if not authorized:
        try:
            auth = require_auth_session(request, db)
            from ..db.models import PlazaItemRecord

            authorized = db.scalar(
                select(PlazaItemRecord.id)
                .join(ShareRecord, ShareRecord.share_id == PlazaItemRecord.share_id)
                .where(
                    ShareRecord.material_id == material.id,
                    PlazaItemRecord.author_user_id == auth.user_id,
                )
            ) is not None
        except ApiError:
            authorized = False
    if not authorized:
        raise resource_unavailable()
    rows = db.scalars(
        select(ShareRecord).where(
            ShareRecord.material_id == material.id,
            ShareRecord.revoked_at.is_(None),
        )
    ).all()
    revoked_at = to_iso(utc_now())
    unlist_shares(db, [row.share_id for row in rows])
    for row in rows:
        row.revoked_at = revoked_at
    db.commit()
    from ..cloud import get_redis_client

    dcs = get_redis_client()
    for row in rows:
        dcs.delete("public_share", row.share_id)
    logger.info("会话 %s 撤销材料 %s 的 %d 条分享链接", ctx.session_id, material.id, len(rows))
    return ok(request, {"revoked": len(rows), "revoked_at": revoked_at})


# ---------------------------------------------------------------------------
# 公开读取端点
# ---------------------------------------------------------------------------


def _shared_payload_response(
    request: Request, share_id: str, db: Session
) -> JSONResponse:
    seed = official_deck(share_id)
    if seed:
        snapshot = {"title": seed["title"], "scene_document": seed, "page_count": len(seed["pages"]),
                    "pages": [{"page_no": page["page_no"]} for page in seed["pages"]]}
        return ok(request, public_payload(SimpleNamespace(share_id=share_id, snapshot_json=snapshot)))
    from ..cloud import get_redis_client

    dcs = get_redis_client()
    cached = dcs.get_json("public_share", share_id)
    if isinstance(cached, dict):
        return ok(request, cached)
    share, _material = load_shared(db, share_id)
    payload = public_payload(share)
    ttl = int(get_settings().redis_share_cache_ttl_s)
    if ttl > 0:
        dcs.set_json("public_share", share_id, payload, ttl_s=ttl)
    return ok(request, payload)


def _shared_page_response(
    share_id: str, page_no: int, db: Session, variant: str
) -> FileResponse:
    share, material = load_shared(db, share_id)
    snapshot = share.snapshot_json if isinstance(share.snapshot_json, Mapping) else {}
    raw_pages = snapshot.get("pages")
    items = [item for item in raw_pages if isinstance(item, Mapping)] if isinstance(raw_pages, list) else []
    target_item = next(
        (item for item in items if item.get("page_no") == page_no),
        None,
    )
    if target_item is None:
        raise resource_unavailable()
    want_erased = variant == "erased"
    raw_name = target_item.get("erased_image") if want_erased else target_item.get("image")
    if not isinstance(raw_name, str) or not raw_name:
        raise resource_unavailable()
    target = _snapshot_page_file(share, material.id, raw_name)
    if target is None:
        raise resource_unavailable()
    return FileResponse(
        path=str(target),
        media_type="image/png",
        headers={"Cache-Control": f"private, max-age={PAGE_CACHE_SECONDS}"},
    )


@router.get(f"{PUBLIC_API_PREFIX}/{{share_id}}", summary="公开读取发布快照（无需会话）")
def get_shared_snapshot(
    share_id: str, request: Request, db: DBDep
) -> JSONResponse:
    """学生端入口数据：只含教学内容，不含任何教师侧标识。"""

    return _shared_payload_response(request, share_id, db)


@router.get(
    f"{PUBLIC_API_PREFIX}/{{share_id}}/pages/{{page_no}}",
    summary="公开只读页图（无需会话）",
)
def get_shared_page(
    share_id: str,
    page_no: int,
    db: DBDep,
    variant: str = Query(default="page", description="page | erased"),
) -> FileResponse:
    """只读页图；文件名来自快照白名单，绝不把 ``data/renders`` 当静态目录。"""

    return _shared_page_response(share_id, page_no, db, variant)


# --- 裸路径别名：``GET /p/{share_id}``（任务书字面要求；不进 OpenAPI） ---


@router.get(f"{PUBLIC_ALIAS_PREFIX}/{{share_id}}", include_in_schema=False)
def get_shared_snapshot_alias(
    share_id: str, request: Request, db: DBDep
) -> JSONResponse:
    return _shared_payload_response(request, share_id, db)


@router.get(
    f"{PUBLIC_ALIAS_PREFIX}/{{share_id}}/pages/{{page_no}}",
    include_in_schema=False,
)
def get_shared_page_alias(
    share_id: str,
    page_no: int,
    db: DBDep,
    variant: str = Query(default="page", description="page | erased"),
) -> FileResponse:
    return _shared_page_response(share_id, page_no, db, variant)


# ---------------------------------------------------------------------------
# P2-11：单文件静态导出（自包含 HTML，断网可开）
# ---------------------------------------------------------------------------

def render_standalone_html(snapshot: Mapping[str, Any], material_id: str) -> str:
    from ..offline import render_offline_deck
    return render_offline_deck(snapshot,material_id,_find_page_file)


@router.post(
    f"{API_PREFIX}/materials/{{material_id}}/export-html",
    summary="导出单文件静态 HTML（断网可开）",
)
def export_material_html(
    material_id: str,
    request: Request,
    ctx: WriteDep,
    db: DBDep,
    body: LearningPublishSelection | None = None,
) -> Response:
    """冻结当前参数，内联全部页图和与在线页面共用的运行时，不创建公开链接。"""

    material = owned_material(db, ctx, material_id)
    snapshot = build_snapshot(db, material, body)
    html_text = render_standalone_html(snapshot, material.id)
    logger.info(
        "会话 %s 导出材料 %s 为单文件 HTML（%d 字节）",
        ctx.session_id,
        material.id,
        len(html_text.encode("utf-8")),
    )
    return Response(
        content=html_text,
        media_type="text/html; charset=utf-8",
        headers={
            "Content-Disposition": f'attachment; filename="{EXPORT_FILENAME}"',
            "Cache-Control": "no-store",
        },
    )


__all__ = [
    "EXPORT_FILENAME",
    "PUBLIC_ALIAS_PREFIX",
    "PUBLIC_API_PREFIX",
    "SNAPSHOT_SCHEMA_VERSION",
    "build_snapshot",
    "document_to_ispec",
    "load_shared",
    "new_share_id",
    "public_payload",
    "render_standalone_html",
    "router",
]
