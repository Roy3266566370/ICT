"""华为云分布式缓存服务（DCS Redis）适配层。

能力：
- JSON 语义缓存（大模型规划结果、公开分享快照），自动统计命中率；
- 基于 Redis ZSET 的分布式滑动窗口限流；
- 只读脱敏健康检查（``PING`` + 实时延迟 + 服务端版本/内存/命中率）。

未配置 ``REDIS_URL`` / ``REDIS_HOST`` 或未安装 ``redis`` 依赖时，自动处于未启用态，
所有读写安全返回空值/放行，不影响本地 SQLite 单机模式与既有单元测试。
"""

from __future__ import annotations

import hashlib
import json
import logging
import threading
import time
from typing import Any
from urllib.parse import urlsplit
from uuid import uuid4

from ..settings import Settings, get_settings

logger = logging.getLogger(__name__)

_CLIENT_LOCK = threading.Lock()
_CLIENT_SINGLETON: DcsRedisClient | None = None

# Keep the check and insertion in one Redis operation across workers.
_SLIDING_RATE_LIMIT = """
local key = KEYS[1]
local cutoff = tonumber(ARGV[1])
redis.call('ZREMRANGEBYSCORE', key, '-inf', cutoff)
local count = redis.call('ZCARD', key)
local limit = tonumber(ARGV[3])
if count >= limit then
    local index = count - limit
    local next_slot = redis.call('ZRANGE', key, index, index, 'WITHSCORES')
    return {0, math.max(1, math.ceil(tonumber(next_slot[2]) - cutoff))}
end
redis.call('ZADD', key, ARGV[2], ARGV[4])
redis.call('EXPIRE', key, tonumber(ARGV[5]))
return {1, 0}
"""


def _redact_redis_target(settings: Settings) -> str:
    """仅返回 host:port，绝不回显用户名或密码。"""

    if settings.redis_url.strip():
        try:
            parsed = urlsplit(settings.redis_url.strip())
            host = parsed.hostname or ""
            port = parsed.port or 6379
            return f"{host}:{port}" if host else "<configured>"
        except Exception:  # noqa: BLE001
            return "<configured>"
    if settings.redis_host.strip():
        return f"{settings.redis_host.strip()}:{settings.redis_port}"
    return ""


class DcsRedisClient:
    """线程安全的华为云 DCS Redis 轻量客户端（支持优雅降级）。"""

    def __init__(self, settings: Settings | None = None) -> None:
        self._settings = settings or get_settings()
        self._prefix = (self._settings.redis_key_prefix or "wanxiang").strip().strip(":")
        self._stats_lock = threading.Lock()
        self._hits = 0
        self._misses = 0
        self._sets = 0
        self._errors = 0
        self._rate_limited_count = 0
        self._raw: Any = None
        self._init_error: str = ""
        self._configured = bool(
            self._settings.redis_url.strip() or self._settings.redis_host.strip()
        )
        if self._configured:
            self._raw = self._build_client()

    def _build_client(self) -> Any:
        try:
            import redis  # type: ignore[import-not-found]
        except ImportError:
            self._init_error = "redis-py 未安装"
            logger.warning("已配置 DCS Redis，但未安装 redis 依赖，自动降级为本地模式")
            return None

        timeout_c = float(self._settings.redis_connect_timeout_s)
        timeout_s = float(self._settings.redis_socket_timeout_s)
        try:
            if self._settings.redis_url.strip():
                return redis.Redis.from_url(
                    self._settings.redis_url.strip(),
                    socket_connect_timeout=timeout_c,
                    socket_timeout=timeout_s,
                    decode_responses=True,
                    health_check_interval=30,
                )
            return redis.Redis(
                host=self._settings.redis_host.strip(),
                port=int(self._settings.redis_port),
                password=self._settings.redis_password or None,
                db=int(self._settings.redis_db),
                ssl=bool(self._settings.redis_ssl),
                socket_connect_timeout=timeout_c,
                socket_timeout=timeout_s,
                decode_responses=True,
                health_check_interval=30,
            )
        except Exception as exc:  # noqa: BLE001
            self._init_error = type(exc).__name__
            logger.warning("初始化 DCS Redis 客户端失败：%s", type(exc).__name__)
            return None

    @property
    def configured(self) -> bool:
        return self._configured

    @property
    def enabled(self) -> bool:
        return self._configured and self._raw is not None

    def _full_key(self, namespace: str, key: str) -> str:
        ns = namespace.strip().strip(":")
        return f"{self._prefix}:{ns}:{key}" if self._prefix else f"{ns}:{key}"

    @staticmethod
    def hash_payload(payload: Any) -> str:
        """为结构化输入生成稳定的 SHA-256 缓存键摘要。"""

        raw = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"), default=str)
        return hashlib.sha256(raw.encode("utf-8")).hexdigest()

    def get_json(self, namespace: str, key: str) -> Any | None:
        """读取 JSON 缓存；未启用、未命中或异常时返回 None。"""

        if not self.enabled:
            return None
        full_key = self._full_key(namespace, key)
        try:
            raw = self._raw.get(full_key)
        except Exception as exc:  # noqa: BLE001
            with self._stats_lock:
                self._errors += 1
            logger.warning("DCS Redis 读取失败（key=%s）：%s", namespace, type(exc).__name__)
            return None
        if raw is None:
            with self._stats_lock:
                self._misses += 1
            return None
        try:
            parsed = json.loads(raw)
        except ValueError:
            return None
        with self._stats_lock:
            self._hits += 1
        return parsed

    def set_json(self, namespace: str, key: str, value: Any, *, ttl_s: int) -> bool:
        """写入带 TTL 的 JSON 缓存。"""

        if not self.enabled or ttl_s <= 0:
            return False
        full_key = self._full_key(namespace, key)
        try:
            serialized = json.dumps(value, ensure_ascii=False, allow_nan=False)
            self._raw.setex(full_key, int(ttl_s), serialized)
            with self._stats_lock:
                self._sets += 1
            return True
        except Exception as exc:  # noqa: BLE001
            with self._stats_lock:
                self._errors += 1
            logger.warning("DCS Redis 写入失败（key=%s）：%s", namespace, type(exc).__name__)
            return False

    def delete(self, namespace: str, key: str) -> bool:
        """删除单条缓存（例如撤回分享链接时主动失效）。"""

        if not self.enabled:
            return False
        full_key = self._full_key(namespace, key)
        try:
            self._raw.delete(full_key)
            return True
        except Exception as exc:  # noqa: BLE001
            with self._stats_lock:
                self._errors += 1
            logger.warning("DCS Redis 删除失败（key=%s）：%s", namespace, type(exc).__name__)
            return False

    def check_sliding_rate_limit(
        self, scope: str, identifier: str, *, window_s: int, limit: int
    ) -> tuple[bool, int]:
        """基于 Redis ZSET 的滑动窗口限流。

        返回 ``(allowed, retry_after_seconds)``；未启用或异常时返回 ``(True, 0)`` 优雅放行。
        """

        if not self.enabled or window_s <= 0 or limit <= 0:
            return True, 0
        now = time.time()
        cutoff = now - float(window_s)
        digest = hashlib.sha256(f"{scope}:{identifier}".encode("utf-8")).hexdigest()[:32]
        full_key = self._full_key("ratelimit", f"{scope}:{digest}")
        try:
            allowed, retry_after = self._raw.eval(
                _SLIDING_RATE_LIMIT, 1, full_key, cutoff, now, limit, uuid4().hex, window_s + 5,
            )
            if not allowed:
                with self._stats_lock:
                    self._rate_limited_count += 1
            return bool(allowed), int(retry_after)
        except Exception as exc:  # noqa: BLE001
            with self._stats_lock:
                self._errors += 1
            logger.warning("DCS Redis 限流检查异常：%s", type(exc).__name__)
            return True, 0

    def health_check(self) -> dict[str, Any]:
        """只读脱敏探活：返回连通状态、延迟与缓存命中统计，绝不含密码。"""

        with self._stats_lock:
            hits, misses, sets, errors = self._hits, self._misses, self._sets, self._errors
            rate_limited_count = self._rate_limited_count
        total = hits + misses
        hit_rate = round(hits / total, 4) if total > 0 else 0.0
        base: dict[str, Any] = {
            "provider": "huaweicloud_dcs_redis",
            "configured": self._configured,
            "connected": False,
            "target": _redact_redis_target(self._settings),
            "db": int(self._settings.redis_db),
            "latency_ms": None,
            "server_version": None,
            "used_memory_human": None,
            "cache_hits": hits,
            "cache_misses": misses,
            "cache_sets": sets,
            "cache_hit_rate": hit_rate,
            "errors": errors,
            "rate_limited_count": rate_limited_count,
        }
        if not self.enabled:
            if self._init_error:
                base["reason"] = self._init_error
            return base
        started = time.perf_counter()
        try:
            pong = bool(self._raw.ping())
            latency_ms = round((time.perf_counter() - started) * 1000.0, 2)
            base["connected"] = pong
            base["latency_ms"] = latency_ms
            if pong:
                try:
                    info_server = self._raw.info("server")
                    info_mem = self._raw.info("memory")
                    base["server_version"] = info_server.get("redis_version")
                    base["used_memory_human"] = info_mem.get("used_memory_human")
                except Exception:  # noqa: BLE001
                    pass
        except Exception as exc:  # noqa: BLE001
            base["connected"] = False
            base["reason"] = type(exc).__name__
        return base


def get_redis_client() -> DcsRedisClient:
    """获取进程内单例 DCS Redis 客户端。"""

    global _CLIENT_SINGLETON
    if _CLIENT_SINGLETON is None:
        with _CLIENT_LOCK:
            if _CLIENT_SINGLETON is None:
                _CLIENT_SINGLETON = DcsRedisClient()
    return _CLIENT_SINGLETON


def reset_redis_client() -> None:
    """测试或配置变更时重置单例缓存。"""

    global _CLIENT_SINGLETON
    with _CLIENT_LOCK:
        _CLIENT_SINGLETON = None


__all__ = ["DcsRedisClient", "get_redis_client", "reset_redis_client"]
