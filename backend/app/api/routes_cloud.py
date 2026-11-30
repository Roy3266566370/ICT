"""华为云原生架构只读健康自检端点（``GET /api/v1/health/cloud``）。

返回当前后端实际连通的云原生服务脱敏状态：
- 华为云 DCS Redis（实时 ``PING`` 延迟、服务端版本、内存与缓存命中率）
- 华为云 OBS 对象存储（实时 ``HEAD`` 桶延迟、桶名、Endpoint 与读写计数）
- 华为云 ModelArts MaaS 文本模型与多模态视觉模型就绪状态
- 数据库方言与脱敏连接描述

严格遵循安全边界：绝不返回任何密钥、密码、AK/SK 或内部敏感凭据。
"""

from __future__ import annotations

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from . import ok
from ..cloud import get_obs_client, get_redis_client
from ..db.session import redact_database_url
from ..model_profiles import vision_profile
from ..settings import get_settings

router = APIRouter(prefix="/api/v1", tags=["cloud"])


@router.get("/health/cloud", summary="华为云服务连通性与缓存命中率脱敏自检")
def cloud_health(request: Request) -> JSONResponse:
    settings = get_settings()
    redis_status = get_redis_client().health_check()
    obs_status = get_obs_client().health_check()
    llm_ready = (
        settings.llm_provider.strip().lower() not in {"", "none", "disabled"}
        and bool(settings.llm_base_url.strip())
        and bool(settings.llm_model.strip())
        and bool(settings.llm_api_key.strip())
    )
    vision_status = vision_profile(settings).status()
    return ok(
        request,
        {
            "database": {
                "target": redact_database_url(settings.database_url),
            },
            "dcs_redis": redis_status,
            "obs": obs_status,
            "maas_llm": {
                "provider": settings.llm_provider,
                "model": settings.llm_model if llm_ready else "",
                "available": llm_ready,
            },
            "vision_model": vision_status,
        },
    )


__all__ = ["router"]
