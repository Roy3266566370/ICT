"""为会触发模型调用的请求应用分布式配额。"""

from fastapi import Request

from ..schemas.errors import rate_limited
from ..settings import get_settings
from .dcs_redis import get_redis_client


def extract_client_ip(request: Request) -> str:
    real_ip = request.headers.get("x-real-ip", "").strip()
    if real_ip:
        return real_ip
    for forwarded_ip in request.headers.get("x-forwarded-for", "").split(","):
        if forwarded_ip.strip():
            return forwarded_ip.strip()
    return request.client.host if request.client else "unknown"


def enforce_ai_rate_limit(
    request: Request, *, session_id: str | None = None, user_id: str | None = None, scope: str = "ai_call"
) -> None:
    settings = get_settings()
    if not settings.ai_rate_limit_enabled:
        return
    if scope == "workshop_ai" and not settings.workshop_ai_rate_limit_enabled:
        return
    redis = get_redis_client()
    if not redis.enabled:
        return

    # 最后登记日配额，避免被短窗拒绝的请求消耗全天额度。
    if scope == "workshop_ai":
        if user_id:
            identity, identifier = "account", user_id
            short_limit = settings.workshop_ai_rate_limit_account_max
            daily_limit = settings.workshop_ai_rate_limit_account_daily_max
        else:
            identity, identifier = "guest_ip", extract_client_ip(request)
            short_limit = settings.workshop_ai_rate_limit_guest_ip_max
            daily_limit = settings.workshop_ai_rate_limit_guest_ip_daily_max
        windows = (
            (f"workshop_ai:{identity}", identifier, settings.ai_rate_limit_window_s, short_limit),
            (f"workshop_ai_daily:{identity}", identifier, 86400, daily_limit),
        )
    else:
        client_ip = extract_client_ip(request)
        windows = (
            (f"{scope}:sid", session_id, settings.ai_rate_limit_window_s, settings.ai_rate_limit_session_max),
            (f"{scope}:ip", client_ip, settings.ai_rate_limit_window_s, settings.ai_rate_limit_ip_max),
            ("ai_daily:ip", client_ip, 86400, settings.ai_rate_limit_daily_ip_max),
        )
    for key, identifier, window_s, limit in windows:
        if not identifier:
            continue
        allowed, retry_after = redis.check_sliding_rate_limit(key, identifier, window_s=window_s, limit=limit)
        if not allowed:
            raise rate_limited(
                f"AI 调用过于频繁，请在 {retry_after} 秒后再试",
                retry_after_seconds=retry_after,
            )
