"""PPT AI 现役按页实验 API（``/api/v1/materials/{material_id}/pages/{page_no}/ai-lab*``）。

旧版全局规划/分支/实验/模板包链路已归档至外部归档目录；本模块保留现役的
按页推荐、按页生成交互实验（含 SSE 流式）及路径误写提示路由。
"""

from __future__ import annotations

import json
import logging
import queue
import threading
from typing import Any

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import Field
from sqlalchemy import select

from ..cloud import enforce_ai_rate_limit
from ..db.models import ElementRecord, PageRecord
from ..ppt_ai.client import PPTAIClient, PPTAIError
from ..ppt_ai.page_lab import (
    MAX_PROGRAM_CHARS,
    PageLabError,
    PageLabSourceError,
    check_page_lab_source,
    collect_page_context,
    generate_page_lab,
    load_cached_lab,
    page_lab_cache_matches,
    save_cached_lab,
)
from ..ppt_ai.response_models import PageLabParameter, Timeline
from ..ppt_ai.util import hash_json
from ..schemas.common import StrictModel as StrictBody
from ..schemas.errors import ApiError, ErrorCode, missing_field, model_unavailable
from ..settings import get_settings
from . import API_PREFIX, DBDep, SessionDep, WriteDep, ok, owned_material

logger = logging.getLogger(__name__)

router = APIRouter(tags=["ppt-ai"])


def _enabled() -> None:
    if not get_settings().ppt_ai_enabled:
        raise ApiError(ErrorCode.FORBIDDEN, "PPT AI 交互增强未开启", status_code=403)


router.dependencies.append(Depends(_enabled))


@router.api_route(
    f"{API_PREFIX}/ppt-ai/materials/{{material_id}}/{{rest:path}}",
    methods=["GET", "POST", "PUT", "PATCH", "DELETE"],
    include_in_schema=False,
)
def wrong_material_ai_prefix(material_id: str, rest: str, ctx: SessionDep) -> None:
    """把常见的错误前缀引到正确端点，避免 404 被误判为会话/归属问题。"""

    _ = ctx
    raise ApiError(
        ErrorCode.MISSING_FIELD,
        (
            "材料操作端点为 /api/v1/materials/{material_id}/ai-*；"
            f"/api/v1/ppt-ai/materials/{material_id}/ 前缀不存在。"
        ),
        status_code=404,
        details={"material_id": material_id, "path": rest},
    )


# ---------------------------------------------------------------------------
# 按页 AI 交互实验
# ---------------------------------------------------------------------------

_PAGE_LAB_LOCKS: dict[tuple[str, int], threading.Lock] = {}
_PAGE_LAB_LOCKS_GUARD = threading.Lock()
_LAB_PROGRESS: dict[tuple[str, int], int] = {}
_LAB_PROGRESS_MESSAGE: dict[tuple[str, int], str] = {}
_PREGEN_ACTIVE: set[tuple[str, int]] = set()
_MATH_SIGNALS = ("=", "∑", "∫", "→", "矩阵", "向量", "导数", "梯度", "概率", "matrix", "vector")
_DECISION_SIGNALS = ("预算", "成本", "roi", "方案", "增长率", "单价", "敏感性", "budget", "profit")
_VISUAL_KINDS = {"chart", "table", "image", "picture", "diagram", "shape"}


def _page_lab_lock(material_id: str, page_no: int) -> threading.Lock:
    with _PAGE_LAB_LOCKS_GUARD:
        return _PAGE_LAB_LOCKS.setdefault((material_id, page_no), threading.Lock())


def _check_page_no(material, page_no: int) -> None:
    if page_no < 1 or page_no > int(material.page_count or 0):
        raise missing_field("页码超出范围", field="page_no")


def _pregenerate_recipe_labs_async(material_id: str, material_title: str, page_nos: list[int]) -> None:
    """后台静默预生成命中配方的推荐页（不阻塞主请求）。"""
    targets: list[int] = []
    with _PAGE_LAB_LOCKS_GUARD:
        for pno in page_nos[:2]:
            key = (material_id, int(pno))
            if key not in _PREGEN_ACTIVE and load_cached_lab(material_id, int(pno)) is None:
                _PREGEN_ACTIVE.add(key)
                targets.append(int(pno))
    if not targets:
        return

    def _worker() -> None:
        from ..db.session import get_session_factory
        from ..ppt_ai.lab_recipes import route_page_recipe

        for pno in targets:
            key = (material_id, pno)
            lock = _page_lab_lock(material_id, pno)
            if not lock.acquire(blocking=False):
                with _PAGE_LAB_LOCKS_GUARD:
                    _PREGEN_ACTIVE.discard(key)
                continue
            try:
                if load_cached_lab(material_id, pno) is not None:
                    continue
                with get_session_factory()() as bg_db:
                    ctx_data = collect_page_context(bg_db, material_id, pno, material_title)
                decision = route_page_recipe(ctx_data)
                if decision.recipe is None:
                    continue
                context_hash = hash_json(ctx_data)
                lab = generate_page_lab(
                    ctx_data,
                    client=PPTAIClient(),
                    material_id=material_id,
                    use_recipes=True,
                )
                lab["context_hash"] = context_hash
                save_cached_lab(material_id, pno, lab)
                logger.info("后台预生成配方实验完成：material=%s page=%d recipe=%s", material_id, pno, decision.recipe.id)
            except Exception as exc:  # noqa: BLE001
                logger.debug("后台预生成跳过（material=%s page=%d）：%s", material_id, pno, exc)
            finally:
                with _PAGE_LAB_LOCKS_GUARD:
                    _PREGEN_ACTIVE.discard(key)
                    lock.release()

    threading.Thread(target=_worker, name=f"pregen-lab-{material_id[:8]}", daemon=True).start()


@router.get(f"{API_PREFIX}/materials/{{material_id}}/ai-recommendations", summary="推荐适合生成 AI 实验的课件页")
def get_ai_recommendations(material_id: str, request: Request, ctx: SessionDep, db: DBDep) -> JSONResponse:
    material = owned_material(db, ctx, material_id)
    pages = db.execute(
        select(PageRecord.page_no, PageRecord.title, PageRecord.excerpt)
        .where(PageRecord.material_id == material.id)
    ).all()
    elements = db.execute(
        select(ElementRecord.page_no, ElementRecord.kind, ElementRecord.text)
        .where(ElementRecord.material_id == material.id)
    ).all()
    by_page: dict[int, list[tuple[str, str]]] = {}
    for page_no, kind, text in elements:
        by_page.setdefault(page_no, []).append((kind, text or ""))

    total = int(material.page_count or 0)
    ranked = []
    for page_no, title, excerpt in pages:
        if not 1 <= page_no <= total:
            continue
        blocks = by_page.get(page_no, [])
        kinds = {kind for kind, _ in blocks}
        text = " ".join((title, excerpt, *(value for _, value in blocks))).lower()
        cached = load_cached_lab(material.id, page_no) is not None
        math_signal = any(word in text for word in _MATH_SIGNALS)
        decision_signal = any(word in text for word in _DECISION_SIGNALS)
        data_signal = bool(kinds & {"chart", "table"})
        visual_signal = bool(kinds & _VISUAL_KINDS)
        closing = page_no == total and not (math_signal or data_signal or decision_signal) and any(
            word in text for word in ("谢谢", "致谢", "thank you", "thanks")
        )
        if not cached:
            body = " ".join((excerpt, *(value for _, value in blocks))).lower()
            if title:
                body = body.replace(title.lower(), "")
            has_body_evidence = any(word in body for word in (*_MATH_SIGNALS, *_DECISION_SIGNALS))
            cover = page_no == 1 and total > 1 and not (data_signal or has_body_evidence or len(body.strip()) > 40)
            if closing or cover:
                continue
        score = 100 * cached + 5 * math_signal + 4 * data_signal + 3 * decision_signal + 2 * visual_signal
        if not score:
            continue
        reason = (
            "本页已有 AI 实验" if cached
            else "检测到公式或图表，适合生成可调参实验" if math_signal or data_signal
            else "检测到决策或数值对比内容" if decision_signal
            else "检测到可用于建模的图示"
        )
        ranked.append((score, page_no, {
            "page_no": page_no,
            "title": title or f"第 {page_no} 页",
            "reason": reason,
            "has_cached_lab": cached,
            "ready": cached,
        }))
    ranked.sort(key=lambda item: (-item[0], item[1]))
    top_items = [item[2] for item in ranked[:3]]
    uncached_pages = [int(item["page_no"]) for item in top_items if not item.get("has_cached_lab")]
    if uncached_pages and get_settings().ppt_ai_enabled:
        _pregenerate_recipe_labs_async(material.id, material.title or "", uncached_pages)
    return ok(request, {"material_id": material.id, "total_pages": total, "recommended_pages": top_items})


class PageLabRevisionBase(StrictBody):
    title: str = Field(max_length=240)
    summary: str = Field(default="", max_length=1000)
    program: str = Field(min_length=1, max_length=MAX_PROGRAM_CHARS)
    params: list[PageLabParameter] = Field(default_factory=list, max_length=6)
    timeline: Timeline | None = None


class PageLabRevision(StrictBody):
    feedback: str = Field(min_length=1, max_length=1000, pattern=r"\S")
    previous: PageLabRevisionBase


class PageLabBody(StrictBody):
    force: bool = False
    revision: PageLabRevision | None = None


@router.get(
    f"{API_PREFIX}/materials/{{material_id}}/pages/{{page_no}}/ai-lab",
    summary="读取本页已生成的 AI 交互实验（无写副作用）",
)
def get_page_lab(
    material_id: str, page_no: int, request: Request, ctx: SessionDep, db: DBDep,
    progress_only: bool = False,
) -> JSONResponse:
    material = owned_material(db, ctx, material_id)
    _check_page_no(material, page_no)
    if progress_only:
        with _PAGE_LAB_LOCKS_GUARD:
            stage = _LAB_PROGRESS.get((material.id, page_no))
            msg = _LAB_PROGRESS_MESSAGE.get((material.id, page_no), "")
        return ok(request, {"stage": stage, "message": msg})
    cached = load_cached_lab(material.id, page_no)
    if cached is not None:
        try:
            context = collect_page_context(db, material.id, page_no, material.title or "")
            check_page_lab_source(context)
            if not page_lab_cache_matches(cached, context, material.id):
                cached = None
        except PageLabError:
            cached = None
    return ok(request, {"lab": cached, "model": PPTAIClient().status()})


@router.post(
    f"{API_PREFIX}/materials/{{material_id}}/pages/{{page_no}}/ai-lab",
    summary="让模型为本页生成可拖动参数的交互实验",
)
def create_page_lab(
    material_id: str, page_no: int, body: PageLabBody, request: Request, ctx: WriteDep, db: DBDep
) -> JSONResponse:
    material = owned_material(db, ctx, material_id)
    _check_page_no(material, page_no)
    lock = _page_lab_lock(material.id, page_no)
    if not lock.acquire(blocking=False):
        raise ApiError(ErrorCode.RATE_LIMITED, "本页的交互正在生成，请稍候", status_code=429)
    key = (material.id, page_no)

    def report_stage(stage: int) -> None:
        with _PAGE_LAB_LOCKS_GUARD:
            _LAB_PROGRESS[key] = stage

    def report_event(event: str, payload: dict[str, Any]) -> None:
        if event == "progress" and isinstance(payload.get("message"), str):
            with _PAGE_LAB_LOCKS_GUARD:
                _LAB_PROGRESS_MESSAGE[key] = payload["message"]

    try:
        report_stage(1)
        cached = None if body.force or body.revision else load_cached_lab(material.id, page_no)
        try:
            context = collect_page_context(db, material.id, page_no, material.title or "")
            if body.revision is None:
                check_page_lab_source(context)
        except PageLabError as exc:
            raise missing_field(str(exc), field="page_no") from exc
        if cached is not None and page_lab_cache_matches(cached, context, material.id):
            return ok(request, {"lab": cached, "cached": True})
        context_hash = hash_json(context)
        enforce_ai_rate_limit(request, session_id=ctx.session_id, scope="page_lab")
        try:
            lab = generate_page_lab(
                context,
                client=PPTAIClient(),
                on_stage=report_stage,
                on_event=report_event,
                material_id=material.id,
                revision=body.revision.model_dump(exclude_none=True) if body.revision else None,
            )
        except PPTAIError as exc:
            raise model_unavailable(str(exc)) from exc
        except PageLabSourceError as exc:
            raise missing_field(str(exc), field="page_no") from exc
        except PageLabError as exc:
            raise model_unavailable(str(exc)) from exc
        lab["context_hash"] = context_hash
        if body.revision is None:
            save_cached_lab(material.id, page_no, lab)
        return ok(request, {"lab": lab, "cached": False})
    finally:
        with _PAGE_LAB_LOCKS_GUARD:
            _LAB_PROGRESS.pop(key, None)
            _LAB_PROGRESS_MESSAGE.pop(key, None)
            lock.release()


@router.post(
    f"{API_PREFIX}/materials/{{material_id}}/pages/{{page_no}}/ai-lab/stream",
    summary="流式生成按页交互实验（实时进度 + 配方骨架先呈现 + 完整验证结果）",
)
def create_page_lab_stream(
    material_id: str, page_no: int, body: PageLabBody, request: Request, ctx: WriteDep, db: DBDep
) -> StreamingResponse:
    material = owned_material(db, ctx, material_id)
    _check_page_no(material, page_no)
    lock = _page_lab_lock(material.id, page_no)
    if not lock.acquire(blocking=False):
        raise ApiError(ErrorCode.RATE_LIMITED, "本页的交互正在生成，请稍候", status_code=429)

    def _encode(ev: str, data: dict[str, Any]) -> str:
        return f"event: {ev}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"

    cached = None if body.force or body.revision else load_cached_lab(material.id, page_no)
    try:
        context = collect_page_context(db, material.id, page_no, material.title or "")
        if body.revision is None:
            check_page_lab_source(context)
    except PageLabError as exc:
        lock.release()
        raise missing_field(str(exc), field="page_no") from exc
    if cached is not None and page_lab_cache_matches(cached, context, material.id):
        lock.release()

        def _cached_stream():
            yield _encode("progress", {"stage": 4, "message": "已命中缓存，直接载入实验"})
            yield _encode("done", {"lab": cached, "cached": True})

        return StreamingResponse(
            _cached_stream(),
            media_type="text/event-stream; charset=utf-8",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    context_hash = hash_json(context)
    db.rollback()
    try:
        enforce_ai_rate_limit(request, session_id=ctx.session_id, scope="page_lab")
    except Exception:
        lock.release()
        raise

    ev_queue: "queue.Queue[tuple[str, dict[str, Any]] | None]" = queue.Queue()
    key = (material.id, page_no)
    mat_id = material.id

    def _run_bg() -> None:
        def _on_stage(st: int) -> None:
            with _PAGE_LAB_LOCKS_GUARD:
                _LAB_PROGRESS[key] = st
            ev_queue.put(("progress", {"stage": st}))

        def _on_event(ev: str, payload: dict[str, Any]) -> None:
            if ev == "progress" and isinstance(payload.get("message"), str):
                with _PAGE_LAB_LOCKS_GUARD:
                    _LAB_PROGRESS_MESSAGE[key] = payload["message"]
            ev_queue.put((ev, payload))

        try:
            _on_stage(1)
            lab = generate_page_lab(
                context,
                client=PPTAIClient(),
                on_stage=_on_stage,
                on_event=_on_event,
                material_id=mat_id,
                revision=body.revision.model_dump(exclude_none=True) if body.revision else None,
            )
            lab["context_hash"] = context_hash
            if body.revision is None:
                save_cached_lab(mat_id, page_no, lab)
            ev_queue.put(("done", {"lab": lab, "cached": False}))
        except (PPTAIError, PageLabError) as exc:
            ev_queue.put(("error", {"message": str(exc)}))
        except Exception as exc:  # noqa: BLE001
            logger.exception("流式生成 page_lab 异常")
            ev_queue.put(("error", {"message": f"实验生成失败：{type(exc).__name__}"}))
        finally:
            with _PAGE_LAB_LOCKS_GUARD:
                _LAB_PROGRESS.pop(key, None)
                _LAB_PROGRESS_MESSAGE.pop(key, None)
                lock.release()
            ev_queue.put(None)

    threading.Thread(target=_run_bg, name=f"stream-lab-{mat_id[:8]}-p{page_no}", daemon=True).start()

    def _gen():
        while True:
            item = ev_queue.get()
            if item is None:
                break
            yield _encode(item[0], item[1])

    return StreamingResponse(
        _gen(),
        media_type="text/event-stream; charset=utf-8",
        headers={"Cache-Control": "no-cache", "Connection": "keep-alive", "X-Accel-Buffering": "no"},
    )


__all__ = ["router"]
