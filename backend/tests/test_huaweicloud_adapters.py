"""华为云 DCS Redis、OBS 对象存储适配器与云端健康端点单元测试。"""

from __future__ import annotations

from typing import Any

from fastapi.testclient import TestClient

from app.cloud.dcs_redis import DcsRedisClient
from app.cloud.obs_storage import ObsStorageClient, _sign_obs_v1
from app.main import create_app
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
        assert "obs" in body
        assert "maas_llm" in body
        assert "database" in body
