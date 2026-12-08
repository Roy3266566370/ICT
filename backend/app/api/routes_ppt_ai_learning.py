"""本页学习问答与健康检查 API（``/api/v1/materials/{material_id}/pages/{page_no}/learning-qa*``）。

旧版 bundle 级原页学习任务端点已归档至外部归档目录；本模块保留现役的
本页问答（含 SSE 流式与实验动作联动）及学习入口健康检查。
"""

from __future__ import annotations

import json
import logging
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import Field, StringConstraints

from ..cloud import enforce_ai_rate_limit
from ..ppt_ai.client import PPTAIError
from ..ppt_ai.page_qa import (
    answer_question,
    collect_pages,
    generate_starter_questions,
    stream_page_question,
)
from ..ppt_ai.util import now_iso
from ..schemas.common import StrictModel as StrictBody
from ..schemas.errors import ApiError, ErrorCode, missing_field, model_unavailable
from ..settings import get_settings
from . import API_PREFIX, DBDep, SessionDep, WriteDep, ok, owned_material

logger = logging.getLogger(__name__)

router = APIRouter(tags=["ppt-ai-learning"])


def _ppt_ai_enabled() -> None:
    if not get_settings().ppt_ai_enabled:
        raise ApiError(ErrorCode.FORBIDDEN, "PPT AI 交互增强未开启", status_code=403)


router.dependencies.append(Depends(_ppt_ai_enabled))


def _learning_enabled() -> None:
    if not get_settings().ppt_ai_learning_enabled:
        raise ApiError(
            ErrorCode.FORBIDDEN,
            "原页学习入口未开启；原稿阅读、编辑与高级管理仍可使用",
            status_code=403,
        )


class PageQuestionTurn(StrictBody):
    question: str = Field(min_length=1, max_length=2000)
    answer: str = Field(min_length=1, max_length=6000)


class PageExperimentParamContext(StrictBody):
    key: str = Field(min_length=1, max_length=64)
    label: str = Field(default="", max_length=64)
    value: float
    min: float | None = None
    max: float | None = None
    step: float | None = None
    unit: str | None = Field(default=None, max_length=16)


class PageExperimentPresetContext(StrictBody):
    id: str = Field(min_length=1, max_length=80)
    label: str = Field(min_length=1, max_length=80)


class PageExperimentContext(StrictBody):
    node_id: str = Field(min_length=1, max_length=120)
    kind: Literal["workshop_plugin", "demo"]
    title: str = Field(default="", max_length=120)
    template_kind: str | None = Field(default=None, max_length=80)
    params: list[PageExperimentParamContext] = Field(default_factory=list, max_length=24)
    presets: list[PageExperimentPresetContext] = Field(default_factory=list, max_length=12)
    has_timeline: bool | None = None
    timeline_t: float | None = None
    playing: bool | None = None
    focus_targets: list[str] = Field(default_factory=list, max_length=16)


class PageQuestionBody(StrictBody):
    question: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=2000)]
    history: list[PageQuestionTurn] = Field(default_factory=list, max_length=4)
    experiments: list[PageExperimentContext] = Field(default_factory=list, max_length=8)
    last_user_action: str | None = Field(default=None, max_length=200)
    applied_local_actions: list[str] = Field(default_factory=list, max_length=8)


PAGE_QA_PATH = f"{API_PREFIX}/materials/{{material_id}}/pages/{{page_no}}/learning-qa"
PAGE_QA_STREAM_PATH = f"{PAGE_QA_PATH}/stream"


def _page_qa_context(db: DBDep, material_id: str, page_no: int):
    _learning_enabled()
    pages = collect_pages(db, material_id, page_no)
    if not pages:
        raise missing_field("页码超出范围", field="page_no")
    return pages


@router.get(PAGE_QA_PATH, summary="准备本页与相邻页的问答上下文")
def prepare_page_question(material_id: str, page_no: int, request: Request, ctx: SessionDep, db: DBDep) -> JSONResponse:
    material = owned_material(db, ctx, material_id)
    pages = _page_qa_context(db, material.id, page_no)
    suggested_questions = generate_starter_questions(page_no, pages)
    return ok(
        request,
        {
            "pages": [
                {"page_no": page["page_no"], "title": page["title"], "has_image": bool(page["_image"])}
                for page in pages
            ],
            "suggested_questions": suggested_questions,
        },
    )


@router.post(PAGE_QA_PATH, summary="用视觉/文本模型回答课件问题（非流式兼容接口）")
def ask_page_question(material_id: str, page_no: int, body: PageQuestionBody, request: Request, ctx: WriteDep, db: DBDep) -> JSONResponse:
    material = owned_material(db, ctx, material_id)
    pages = _page_qa_context(db, material.id, page_no)
    db.rollback()
    enforce_ai_rate_limit(request, session_id=ctx.session_id, scope="learning_qa")
    try:
        answer = answer_question(
            page_no,
            pages,
            body.question,
            [turn.model_dump() for turn in body.history],
            experiments=[exp.model_dump() for exp in body.experiments] if body.experiments else None,
            material_id=material.id,
            last_user_action=body.last_user_action,
        )
    except PPTAIError as error:
        raise model_unavailable(str(error)) from error
    return ok(request, answer.model_dump())


def _encode_sse(event: str, payload: dict[str, Any]) -> str:
    return f"event: {event}\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n"


@router.post(PAGE_QA_STREAM_PATH, summary="流式（SSE）回答本页课件问题并拆分实验动作路径")
def ask_page_question_stream(
    material_id: str, body: PageQuestionBody, page_no: int, request: Request, ctx: WriteDep, db: DBDep
) -> StreamingResponse:
    material = owned_material(db, ctx, material_id)
    pages = _page_qa_context(db, material.id, page_no)
    db.rollback()
    enforce_ai_rate_limit(request, session_id=ctx.session_id, scope="learning_qa")

    history_dump = [turn.model_dump() for turn in body.history]
    experiments_dump = [exp.model_dump() for exp in body.experiments] if body.experiments else None
    last_user_action = body.last_user_action
    applied_local_actions = list(body.applied_local_actions or [])
    question = body.question
    mat_id = material.id

    def _event_stream():
        try:
            for event_name, payload in stream_page_question(
                page_no,
                pages,
                question,
                history_dump,
                experiments=experiments_dump,
                material_id=mat_id,
                last_user_action=last_user_action,
                applied_local_actions=applied_local_actions or None,
            ):
                yield _encode_sse(event_name, payload)
        except PPTAIError as error:
            yield _encode_sse("error", {"code": error.code, "message": str(error), "retryable": error.retryable})
        except Exception as error:  # noqa: BLE001
            logger.exception("本页学习 SSE 流式问答异常")
            yield _encode_sse(
                "error",
                {"code": "MODEL_UNAVAILABLE", "message": f"问答服务暂时不可用：{type(error).__name__}", "retryable": True},
            )

    return StreamingResponse(
        _event_stream(),
        media_type="text/event-stream; charset=utf-8",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@router.get(
    f"{API_PREFIX}/materials/{{material_id}}/ai-learning/health",
    summary="学习入口能力（供前端决定是否显示入口）",
)
def learning_health(material_id: str, request: Request, ctx: SessionDep, db: DBDep) -> JSONResponse:
    material = owned_material(db, ctx, material_id)
    return ok(
        request,
        {
            "pp_enabled": get_settings().ppt_ai_enabled,
            "learning_enabled": get_settings().ppt_ai_learning_enabled,
            "material_id": material.id,
            "checked_at": now_iso(),
        },
    )


__all__ = ["router"]
