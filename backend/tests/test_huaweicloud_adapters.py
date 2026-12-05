"""华为云 DCS Redis、OBS 对象存储适配器与云端健康端点单元测试。"""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
import yaml
from fastapi.testclient import TestClient
from starlette.requests import Request

from app.api import routes_ppt_ai
from app.cloud.dcs_redis import DcsRedisClient
from app.cloud.obs_storage import ObsStorageClient, _sign_obs_v1
from app.main import create_app
from app.schemas.errors import ApiError, ErrorCode, rate_limited
from app.settings import Settings


class _FakeRedis:
    def __init__(self) -> None:
        self.store: dict[str, str] = {}
        self.zsets: dict[str, list[tuple[str, float]]] = {}

    def get(self, key: str) -> str | None:
        return self.store.get(key)

    def setex(self, key: str, _ttl: int, value: str) -> bool:
        self.store[key] = value
        return True

    def delete(self, key: str) -> int:
        return 1 if self.store.pop(key, None) is not None else 0

    def ping(self) -> bool:
        return True

    def info(self, section: str) -> dict[str, Any]:
        if section == "server":
            return {"redis_version": "7.0.15"}
        return {"used_memory_human": "2.10M"}


def test_dcs_redis_unconfigured_graceful_fallback() -> None:
    client = DcsRedisClient(Settings(redis_host="", redis_url=""))
    assert client.configured is False
    assert client.enabled is False
    assert client.get_json("public_share", "abc") is None
    assert client.set_json("public_share", "abc", {"ok": True}, ttl_s=60) is False
    assert client.check_sliding_rate_limit("login", "user", window_s=60, limit=5) == (True, 0)
    health = client.health_check()
    assert health["configured"] is False
    assert health["connected"] is False


def test_dcs_redis_cache_hit_rate_and_redaction() -> None:
    settings = Settings(
        redis_host="10.0.0.10",
        redis_port=6379,
        redis_password="SuperSecretPassword!123",
    )
    client = DcsRedisClient(settings)
    client._raw = _FakeRedis()

    assert client.get_json("ppt_ai_llm", "k1") is None
    assert client.set_json("ppt_ai_llm", "k1", {"plan": [1, 2, 3]}, ttl_s=120) is True
    assert client.get_json("ppt_ai_llm", "k1") == {"plan": [1, 2, 3]}
    assert client.delete("ppt_ai_llm", "k1") is True
    assert client.get_json("ppt_ai_llm", "k1") is None

    health = client.health_check()
    assert health["connected"] is True
    assert health["target"] == "10.0.0.10:6379"
    assert health["server_version"] == "7.0.15"
    assert health["cache_hits"] == 1
    assert health["cache_misses"] == 2
    assert health["cache_sets"] == 1
    assert "SuperSecretPassword" not in str(health)


def test_obs_unconfigured_and_signature_redaction() -> None:
    client = ObsStorageClient(Settings(obs_enabled=False, obs_bucket="", obs_access_key="", obs_secret_key=""))
    assert client.configured is False
    assert client.enabled is False
    assert client.put_bytes("uploads/m1/source.pptx", b"abc") is False
    assert client.get_bytes("uploads/m1/source.pptx") is None

    auth = _sign_obs_v1(
        access_key="TESTAK",
        secret_key="TESTSK",
        method="PUT",
        bucket="demo-bucket",
        object_key="wanxiang/uploads/m1/source.pptx",
        date_gmt="Mon, 30 Nov 2026 10:00:00 GMT",
        content_type="application/octet-stream",
    )
    assert auth.startswith("OBS TESTAK:")

    cfg_client = ObsStorageClient(
        Settings(
            obs_enabled=False,
            obs_bucket="demo-bucket",
            obs_access_key="MY_ACCESS_KEY",
            obs_secret_key="MY_SUPER_SECRET_KEY",
        )
    )
    health = cfg_client.health_check()
    assert health["bucket"] == "demo-bucket"
    assert "MY_ACCESS_KEY" not in str(health)
    assert "MY_SUPER_SECRET_KEY" not in str(health)


def test_health_cloud_endpoint() -> None:
    app = create_app()
    with TestClient(app) as tc:
        resp = tc.get("/api/v1/health/cloud")
        assert resp.status_code == 200
        body = resp.json()["data"]
        assert "dcs_redis" in body
        assert isinstance(body["dcs_redis"]["rate_limited_count"], int)
        assert "obs" in body
        assert "maas_llm" in body
        assert "database" in body


def _request(**headers: str) -> Request:
    return Request({
        "type": "http", "client": ("10.0.0.1", 1234),
        "headers": [(key.replace("_", "-").encode(), value.encode()) for key, value in headers.items()],
    })


@pytest.mark.parametrize(("headers", "expected"), [
    ({"x_real_ip": "1.2.3.4", "x_forwarded_for": "5.6.7.8"}, "1.2.3.4"),
    ({"x_forwarded_for": " , 1.2.3.4, 10.0.0.1"}, "1.2.3.4"),
    ({}, "10.0.0.1"),
])
def test_extract_client_ip(headers, expected):
    from app.cloud import extract_client_ip

    assert extract_client_ip(_request(**headers)) == expected


def test_ai_rate_limit_without_redis(monkeypatch):
    from app.cloud import ai_rate_limit

    settings = Settings(ai_rate_limit_enabled=True, redis_host="", redis_url="", ai_rate_limit_session_max=2)
    monkeypatch.setattr(ai_rate_limit, "get_settings", lambda: settings)
    monkeypatch.setattr(ai_rate_limit, "get_redis_client", lambda: DcsRedisClient(settings))
    for _ in range(5):
        ai_rate_limit.enforce_ai_rate_limit(_request(), session_id="session")


def test_ai_rate_limit_session_and_shared_daily_budget(monkeypatch):
    from app.cloud import ai_rate_limit

    settings = Settings(ai_rate_limit_enabled=True, redis_host="redis",
                        ai_rate_limit_session_max=2, ai_rate_limit_daily_ip_max=3)
    monkeypatch.setattr(ai_rate_limit, "get_settings", lambda: settings)
    client = DcsRedisClient(settings)
    calls: dict[str, int] = {}

    def eval_window(_script, key_count, key, cutoff, now, limit, member, ttl):
        assert key_count == 1
        calls[key] = calls.get(key, 0) + 1
        return [0, 1] if calls[key] > limit else [1, 0]

    redis = _FakeRedis()
    redis.eval = eval_window
    client._raw = redis
    monkeypatch.setattr(ai_rate_limit, "get_redis_client", lambda: client)
    for _ in range(2):
        ai_rate_limit.enforce_ai_rate_limit(_request(), session_id="session")
    with pytest.raises(ApiError) as rejected:
        ai_rate_limit.enforce_ai_rate_limit(_request(), session_id="session")
    assert rejected.value.status_code == 429
    assert rejected.value.code == ErrorCode.RATE_LIMITED
    assert rejected.value.details["retry_after_seconds"] >= 1
    ai_rate_limit.enforce_ai_rate_limit(_request(), session_id="another", scope="document_ai")
    with pytest.raises(ApiError):
        ai_rate_limit.enforce_ai_rate_limit(_request(), scope="page_lab")
    assert client.health_check()["rate_limited_count"] == 2


def test_all_ai_request_scopes_skip_quota_storage_by_default(monkeypatch):
    from app.cloud import ai_rate_limit

    settings = Settings()
    monkeypatch.setattr(ai_rate_limit, "get_settings", lambda: settings)

    def unexpected_redis():
        pytest.fail("Disabled AI request limits must bypass quota storage")

    monkeypatch.setattr(ai_rate_limit, "get_redis_client", unexpected_redis)
    for scope in ("document_ai", "ppt_ai_task", "page_lab", "learning_qa", "learning_task", "workshop_ai"):
        ai_rate_limit.enforce_ai_rate_limit(_request(), session_id="session", user_id="teacher", scope=scope)


def test_workshop_can_bypass_an_explicitly_enabled_global_limit(monkeypatch):
    from app.cloud import ai_rate_limit

    settings = Settings(ai_rate_limit_enabled=True, workshop_ai_rate_limit_enabled=False)
    monkeypatch.setattr(ai_rate_limit, "get_settings", lambda: settings)
    calls = []

    def check(scope, identifier, *, window_s, limit):
        calls.append(scope)
        return False, 1

    monkeypatch.setattr(ai_rate_limit, "get_redis_client", lambda: SimpleNamespace(
        enabled=True, check_sliding_rate_limit=check,
    ))
    ai_rate_limit.enforce_ai_rate_limit(_request(), session_id="guest", scope="workshop_ai")
    ai_rate_limit.enforce_ai_rate_limit(_request(), session_id="teacher", user_id="user", scope="workshop_ai")
    assert calls == []
    with pytest.raises(ApiError):
        ai_rate_limit.enforce_ai_rate_limit(_request(), session_id="teacher", scope="document_ai")
    assert calls == ["document_ai:sid"]


def test_workshop_ai_uses_account_or_guest_ip_with_separate_windows(monkeypatch):
    from app.cloud import ai_rate_limit

    settings = Settings(ai_rate_limit_enabled=True, workshop_ai_rate_limit_enabled=True,
                        workshop_ai_rate_limit_account_max=2, workshop_ai_rate_limit_account_daily_max=3,
                        workshop_ai_rate_limit_guest_ip_max=2, workshop_ai_rate_limit_guest_ip_daily_max=4)
    monkeypatch.setattr(ai_rate_limit, "get_settings", lambda: settings)
    counts: dict[tuple[str, str, int], int] = {}

    def check(scope, identifier, *, window_s, limit):
        key = scope, identifier, window_s
        if counts.get(key, 0) >= limit:
            return False, window_s
        counts[key] = counts.get(key, 0) + 1
        return True, 0

    monkeypatch.setattr(ai_rate_limit, "get_redis_client", lambda: SimpleNamespace(
        enabled=True, check_sliding_rate_limit=check,
    ))
    campus = _request(x_real_ip="192.0.2.10")
    elsewhere = _request(x_real_ip="192.0.2.20")

    def workshop(request, session_id, user_id=None):
        ai_rate_limit.enforce_ai_rate_limit(request, session_id=session_id, user_id=user_id, scope="workshop_ai")

    workshop(campus, "first-session", "teacher")
    workshop(elsewhere, "second-session", "teacher")
    with pytest.raises(ApiError) as rejected:
        workshop(campus, "third-session", "teacher")
    assert rejected.value.details["retry_after_seconds"] == 600
    workshop(campus, "student-session", "student")

    workshop(campus, "guest-1")
    workshop(campus, "guest-2")
    with pytest.raises(ApiError):
        workshop(campus, "guest-3")
    workshop(elsewhere, "guest-4")
    workshop(campus, "student-session", "student")

    del counts[("workshop_ai:account", "teacher", 600)]
    workshop(campus, "third-session", "teacher")
    with pytest.raises(ApiError) as rejected:
        workshop(campus, "third-session", "teacher")
    assert rejected.value.details["retry_after_seconds"] == 86400
    assert counts[("workshop_ai_daily:guest_ip", "192.0.2.10", 86400)] == 2
    assert all(scope != "ai_daily:ip" for scope, _, _ in counts)


@pytest.mark.parametrize("modern_cache", [False, True])
def test_page_lab_cache_skips_rate_limit(monkeypatch, modern_cache):
    context = {"page_no": 1, "page_text": "Two forces cancel when their directions are opposite."}
    lab = {"context_hash": routes_ppt_ai.hash_json(context)} if modern_cache else {"legacy": True}
    monkeypatch.setattr(routes_ppt_ai, "owned_material", lambda *_: SimpleNamespace(id="m1", title="Test", page_count=1))
    monkeypatch.setattr(routes_ppt_ai, "load_cached_lab", lambda *_: lab)
    monkeypatch.setattr(routes_ppt_ai, "collect_page_context", lambda *_: context)

    def deny(*args, **kwargs):
        raise rate_limited(retry_after_seconds=30)

    monkeypatch.setattr(routes_ppt_ai, "enforce_ai_rate_limit", deny)
    args = (_request(), SimpleNamespace(session_id="s1"), None)
    response = routes_ppt_ai.create_page_lab("m1", 1, routes_ppt_ai.PageLabBody(), *args)
    assert response.status_code == 200
    with pytest.raises(ApiError, match=".") as rejected:
        routes_ppt_ai.create_page_lab("m1", 1, routes_ppt_ai.PageLabBody(force=True), *args)
    assert rejected.value.status_code == 429


@pytest.mark.parametrize("stream", [False, True])
def test_page_lab_navigation_page_does_not_reuse_legacy_cache(monkeypatch, stream):
    monkeypatch.setattr(routes_ppt_ai, "owned_material", lambda *_: SimpleNamespace(id="m1", title="Test", page_count=1))
    monkeypatch.setattr(routes_ppt_ai, "load_cached_lab", lambda *_: {"legacy": True})
    monkeypatch.setattr(routes_ppt_ai, "collect_page_context", lambda *_: {"page_no": 1, "page_title": "目录"})
    endpoint = routes_ppt_ai.create_page_lab_stream if stream else routes_ppt_ai.create_page_lab
    with pytest.raises(ApiError, match="换到.*正文"):
        endpoint("m1", 1, routes_ppt_ai.PageLabBody(), _request(), SimpleNamespace(session_id="s1"), None)


def test_compose_passes_ai_budget_settings():
    root = Path(__file__).resolve().parents[2]
    compose = yaml.safe_load((root / "deploy/docker-compose.yml").read_text(encoding="utf-8"))
    environment = compose["services"]["backend"]["environment"]
    defaults = {
        "PPT_AI_MAX_LLM_TOKENS": 4096,
        "PPT_AI_MAX_ARTIFACT_BYTES": 8388608,
        "PPT_AI_LEARNING_BROWSER_TIMEOUT_S": 60.0,
        "PPT_AI_VIEW_TIMEOUT_MS": 200,
        "PPT_AI_INLINE_DISPATCH": "true",
        "AI_RATE_LIMIT_ENABLED": "false",
        "AI_RATE_LIMIT_WINDOW_S": 600,
        "AI_RATE_LIMIT_SESSION_MAX": 20,
        "AI_RATE_LIMIT_IP_MAX": 40,
        "AI_RATE_LIMIT_DAILY_IP_MAX": 150,
        "WORKSHOP_AI_RATE_LIMIT_ENABLED": "false",
    }
    for name, default in defaults.items():
        assert environment[name] == f"${{{name}:-{default}}}"

@pytest.mark.parametrize("stream", [False, True])
def test_page_lab_revision_uses_model_without_replacing_cached_preview(monkeypatch, stream):
    context = {"page_no": 1, "page_text": "Normal distribution"}
    revision = routes_ppt_ai.PageLabRevision(
        feedback="Show interval probability",
        previous={"title": "Current preview", "program": "function render(input) {}"},
    )
    monkeypatch.setattr(routes_ppt_ai, "owned_material", lambda *_: SimpleNamespace(id="m1", title="Test", page_count=1))
    monkeypatch.setattr(routes_ppt_ai, "collect_page_context", lambda *_: context)
    monkeypatch.setattr(routes_ppt_ai, "enforce_ai_rate_limit", lambda *_, **__: None)

    def unexpected_cache(*_args):
        pytest.fail("A revision draft must not read or replace the default preview cache")

    monkeypatch.setattr(routes_ppt_ai, "load_cached_lab", unexpected_cache)
    monkeypatch.setattr(routes_ppt_ai, "save_cached_lab", unexpected_cache)
    requests = []

    def generate(page, **options):
        requests.append((page, options["revision"]))
        return {"title": "Revised"}

    monkeypatch.setattr(routes_ppt_ai, "generate_page_lab", generate)
    args = ("m1", 1, routes_ppt_ai.PageLabBody(revision=revision), _request(),
            SimpleNamespace(session_id="s1"), SimpleNamespace(rollback=lambda: None))
    if stream:
        import asyncio

        response = routes_ppt_ai.create_page_lab_stream(*args)

        async def read_events():
            return [item async for item in response.body_iterator]

        events = asyncio.run(read_events())
        assert any(item.startswith("event: done") for item in events)
    else:
        response = routes_ppt_ai.create_page_lab(*args)
        assert response.status_code == 200
    assert requests == [(context, revision.model_dump(exclude_none=True))]
