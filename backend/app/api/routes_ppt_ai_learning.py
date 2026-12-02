"""原页学习私有 API（``/api/v1/materials/{material_id}/ai-learning*``）。

读接口无生成副作用；准备、讲解、提问、执行、保存练习与预览均为显式写/任务接口。
全部沿用现有归属、Origin、CSRF 与错误封装；关闭开关时入口不可用，但原阅读照常。
"""

from __future__ import annotations

import json
import logging
import re
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, Query, Request
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from ..cloud import enforce_ai_rate_limit
from ..db.models import MaterialRecord
from ..schemas.errors import ApiError, ErrorCode, missing_field, model_unavailable
from ..settings import get_settings
from . import API_PREFIX, DBDep, SessionDep, WriteDep, ok, owned_material
from ..ppt_ai.learning import build_learning_page
from ..ppt_ai.learning_practices import list_practices
from ..ppt_ai.learning_types import LearningContext, LearningPublishSelection
from ..ppt_ai.client import PPTAIError
from ..ppt_ai.page_qa import (
    answer_question,
    collect_pages,
    generate_starter_questions,
    stream_page_question,
)
from ..ppt_ai.tasks import dispatch_async, enqueue_task
from ..ppt_ai.util import now_iso

logger = logging.getLogger(__name__)

router = APIRouter(tags=["ppt-ai-learning"])

OPERATION_PATTERN = re.compile(r"^[A-Za-z0-9_.:-]{1,100}$")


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


class StrictBody(BaseModel):
    model_config = ConfigDict(extra="forbid")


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
    db.rollback()  # Release the database connection before the model request.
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
    db.rollback()  # 流式调用期间不占用数据库连接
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


class PrepareBody(StrictBody):
    expected_document_revision: int | None = Field(default=None, ge=0)
    region_ids: list[str] = Field(default_factory=list, max_length=100)
    purpose: str = Field(default="", max_length=500)
    operation_id: str = Field(min_length=1, max_length=100)


class ExplanationBody(StrictBody):
    context: LearningContext
    mode: Literal["concept", "change"] = "concept"
    operation_id: str = Field(min_length=1, max_length=100)


class QuestionBody(StrictBody):
    context: LearningContext
    question: str = Field(min_length=1, max_length=2000)
    suggested_action: Literal[
        "explain", "run_experiment", "solve_target", "compare", "counterexample"
    ] | None = None
    operation_id: str = Field(min_length=1, max_length=100)


class ExecuteBody(StrictBody):
    context: LearningContext
    operation_id: str = Field(min_length=1, max_length=100)


class PracticeBody(StrictBody):
    context: LearningContext
    title: str = Field(default="", max_length=200)
    operation_id: str = Field(min_length=1, max_length=100)


class PreviewBody(StrictBody):
    selection: LearningPublishSelection


class VerifyBody(StrictBody):
    bundle_id: str = Field(min_length=1, max_length=96)
    expected_bundle_revision: int = Field(ge=1)
    branch_id: str = Field(min_length=1, max_length=96)
    expected_branch_revision: int = Field(ge=1)
    expected_document_revision: int | None = Field(default=None, ge=0)
    selected_learning_item_ids: list[str] = Field(default_factory=list, max_length=200)
    operation_id: str = Field(min_length=1, max_length=100)


def _check_operation(operation_id: str) -> None:
    if OPERATION_PATTERN.match(operation_id or "") is None:
        raise missing_field("操作标识不合法", field="operation_id")


def _task_response(request: Request, row, material: MaterialRecord) -> JSONResponse:
    return ok(
        request,
        {
            "task_id": row.id,
            "status": row.status,
            "stage": row.stage,
            "status_url": f"{API_PREFIX}/materials/{material.id}/ai-tasks/{row.id}",
        },
        status_code=202,
    )


@router.get(
    f"{API_PREFIX}/materials/{{material_id}}/ai-learning",
    summary="按页读取学习呈现（只读，不调用模型）",
)
def get_learning_page(
    material_id: str,
    request: Request,
    ctx: SessionDep,
    db: DBDep,
    page_no: int = Query(default=1, ge=1, le=500),
    node_id: str | None = Query(default=None, max_length=96),
) -> JSONResponse:
    material = owned_material(db, ctx, material_id)
    page = build_learning_page(
        db, material=material, session_id=ctx.session_id, page_no=page_no, node_id=node_id
    )
    return ok(request, page.model_dump(mode="json"))


@router.post(
    f"{API_PREFIX}/materials/{{material_id}}/ai-learning/prepare",
    status_code=202,
    summary="准备本页学习内容（复用规划/编译，异步）",
)
def prepare_learning(
    material_id: str, body: PrepareBody, request: Request, ctx: WriteDep, db: DBDep
) -> JSONResponse:
    _learning_enabled()
    _check_operation(body.operation_id)
    material = owned_material(db, ctx, material_id)
    task = enqueue_task(
        db,
        session_id=ctx.session_id,
        material_id=material.id,
        kind="ai_learn_prepare",
        operation_id=body.operation_id,
        before_commit=lambda: enforce_ai_rate_limit(request, session_id=ctx.session_id, scope="learning_task"),
        input_version=body.expected_document_revision or 0,
        input_json={
            "expected_document_revision": body.expected_document_revision,
            "region_ids": body.region_ids,
            "purpose": body.purpose,
        },
    )
    dispatch_async(task.id)
    return _task_response(request, task, material)


@router.post(
    f"{API_PREFIX}/materials/{{material_id}}/ai-learning/explanations",
    status_code=202,
    summary="生成或复用与当前条件匹配的讲解",
)
def create_explanation(
    material_id: str, body: ExplanationBody, request: Request, ctx: WriteDep, db: DBDep
) -> JSONResponse:
    _learning_enabled()
    _check_operation(body.operation_id)
    material = owned_material(db, ctx, material_id)
    task = enqueue_task(
        db,
        session_id=ctx.session_id,
        material_id=material.id,
        kind="ai_learn_explain",
        operation_id=body.operation_id,
        before_commit=lambda: enforce_ai_rate_limit(request, session_id=ctx.session_id, scope="learning_task"),
        input_hash=body.context.input_hash or "",
        input_json={
            "context": body.context.model_dump(mode="json"),
            "mode": body.mode,
        },
    )
    dispatch_async(task.id)
    return _task_response(request, task, material)


@router.post(
    f"{API_PREFIX}/materials/{{material_id}}/ai-learning/questions",
    status_code=202,
    summary="当前上下文提问（受限意图；返回答案卡或待确认草案）",
)
def create_question(
    material_id: str, body: QuestionBody, request: Request, ctx: WriteDep, db: DBDep
) -> JSONResponse:
    _learning_enabled()
    _check_operation(body.operation_id)
    material = owned_material(db, ctx, material_id)
    task = enqueue_task(
        db,
        session_id=ctx.session_id,
        material_id=material.id,
        kind="ai_learn_question",
        operation_id=body.operation_id,
        before_commit=lambda: enforce_ai_rate_limit(request, session_id=ctx.session_id, scope="learning_task"),
        input_hash=body.context.input_hash or "",
        input_json={
            "context": body.context.model_dump(mode="json"),
            "question": body.question,
            "suggested_action": body.suggested_action,
        },
    )
    dispatch_async(task.id)
    return _task_response(request, task, material)


@router.post(
    f"{API_PREFIX}/materials/{{material_id}}/ai-learning/actions/{{action_id}}/execute",
    status_code=202,
    summary="执行已落库的学习草案（显式确认后）",
)
def execute_action(
    material_id: str,
    action_id: str,
    body: ExecuteBody,
    request: Request,
    ctx: WriteDep,
    db: DBDep,
) -> JSONResponse:
    _learning_enabled()
    _check_operation(body.operation_id)
    material = owned_material(db, ctx, material_id)
    task = enqueue_task(
        db,
        session_id=ctx.session_id,
        material_id=material.id,
        kind="ai_learn_execute",
        operation_id=body.operation_id,
        input_hash=body.context.input_hash or "",
        input_json={
            "action_id": action_id,
            "context": body.context.model_dump(mode="json"),
        },
    )
    dispatch_async(task.id)
    return _task_response(request, task, material)


@router.post(
    f"{API_PREFIX}/materials/{{material_id}}/ai-learning/practices",
    status_code=202,
    summary="保存个人探索（独立 practice 分支，不改课件基准）",
)
def create_practice(
    material_id: str, body: PracticeBody, request: Request, ctx: WriteDep, db: DBDep
) -> JSONResponse:
    _learning_enabled()
    _check_operation(body.operation_id)
    material = owned_material(db, ctx, material_id)
    task = enqueue_task(
        db,
        session_id=ctx.session_id,
        material_id=material.id,
        kind="ai_learn_practice",
        operation_id=body.operation_id,
        input_hash=body.context.input_hash or "",
        input_json={
            "context": body.context.model_dump(mode="json"),
            "title": body.title,
        },
    )
    dispatch_async(task.id)
    return _task_response(request, task, material)


@router.get(
    f"{API_PREFIX}/materials/{{material_id}}/ai-learning/practices",
    summary="列出本人保存的探索（不含他人记录）",
)
def get_practices(
    material_id: str,
    request: Request,
    ctx: SessionDep,
    db: DBDep,
    bundle_id: str | None = Query(default=None, max_length=96),
) -> JSONResponse:
    material = owned_material(db, ctx, material_id)
    items = list_practices(
        db, session_id=ctx.session_id, material_id=material.id, bundle_id=bundle_id
    )
    return ok(
        request,
        {"items": [item.model_dump(mode="json") for item in items], "count": len(items)},
    )


@router.post(
    f"{API_PREFIX}/materials/{{material_id}}/ai-learning/validate",
    status_code=202,
    summary="服务端受信浏览器验证（生成临时离线 HTML 并实际点击）",
)
def verify_learning_runtime(
    material_id: str, body: VerifyBody, request: Request, ctx: WriteDep, db: DBDep
) -> JSONResponse:
    _learning_enabled()
    _check_operation(body.operation_id)
    material = owned_material(db, ctx, material_id)
    task = enqueue_task(
        db,
        session_id=ctx.session_id,
        material_id=material.id,
        kind="ai_learn_verify",
        operation_id=body.operation_id,
        input_json={
            "bundle_id": body.bundle_id,
            "expected_bundle_revision": body.expected_bundle_revision,
            "branch_id": body.branch_id,
            "expected_branch_revision": body.expected_branch_revision,
            "expected_document_revision": body.expected_document_revision,
            "selected_learning_item_ids": body.selected_learning_item_ids,
        },
    )
    dispatch_async(task.id)
    return _task_response(request, task, material)


@router.post(
    f"{API_PREFIX}/materials/{{material_id}}/ai-learning/preview",
    summary="接收者预览（与正式分享共用冻结逻辑；不创建公开链接）",
)
def preview_learning(
    material_id: str, body: PreviewBody, request: Request, ctx: WriteDep, db: DBDep
) -> JSONResponse:
    _learning_enabled()
    material = owned_material(db, ctx, material_id)
    from ..ppt_ai.learning_publish import preview_publication

    result = preview_publication(
        db,
        material=material,
        session_id=ctx.session_id,
        selection=body.selection,
    )
    return ok(request, result)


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
