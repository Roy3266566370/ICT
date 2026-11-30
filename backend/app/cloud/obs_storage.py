"""华为云对象存储服务（OBS）轻量原生客户端（零额外重依赖）。

基于华为云官方 OBS REST API V1 签名协议（``Authorization: OBS <AK>:<Signature>``）
与 Virtual-Hosted 域名（``https://<bucket>.<endpoint_host>/<key>``）实现，复用后端
已安装的 ``httpx`` 与标准库 ``hmac``/``hashlib``，无需引入额外重型 SDK。

安全边界：
- AK / SK 仅从环境变量读取，绝不写入日志、响应体或前端；
- 未配置 OBS 参数时自动处于关闭态，所有同步方法安全空操作，不影响本地单测与离线运行。
"""

from __future__ import annotations

import base64
import email.utils
import hashlib
import hmac
import logging
import mimetypes
import threading
import time
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlsplit

import httpx

from ..settings import Settings, get_settings

logger = logging.getLogger(__name__)

_OBS_LOCK = threading.Lock()
_OBS_SINGLETON: ObsStorageClient | None = None


def _normalize_endpoint(endpoint: str) -> tuple[str, str]:
    raw = (endpoint or "").strip().rstrip("/")
    if not raw:
        return "https", ""
    if "://" not in raw:
        raw = "https://" + raw
    parsed = urlsplit(raw)
    scheme = parsed.scheme or "https"
    host = parsed.netloc or parsed.path
    return scheme, host.strip("/")


def _sign_obs_v1(
    *,
    access_key: str,
    secret_key: str,
    method: str,
    bucket: str,
    object_key: str,
    date_gmt: str,
    content_type: str = "",
    content_md5: str = "",
) -> str:
    """计算华为云 OBS V1 请求签名头值。"""

    encoded_key = quote(object_key.lstrip("/"), safe="/-_.~")
    canonical_resource = f"/{bucket}/{encoded_key}" if encoded_key else f"/{bucket}/"
    string_to_sign = "\n".join(
        [
            method.upper(),
            content_md5,
            content_type,
            date_gmt,
            canonical_resource,
        ]
    )
    digest = hmac.new(
        secret_key.encode("utf-8"),
        string_to_sign.encode("utf-8"),
        hashlib.sha1,
    ).digest()
    signature = base64.b64encode(digest).decode("ascii")
    return f"OBS {access_key}:{signature}"


class ObsStorageClient:
    """华为云 OBS 原生 REST 适配器（支持 Write-Through 同步与只读探活）。"""

    def __init__(self, settings: Settings | None = None) -> None:
        self._settings = settings or get_settings()
        self._scheme, self._endpoint_host = _normalize_endpoint(self._settings.obs_endpoint)
        self._bucket = (self._settings.obs_bucket or "").strip()
        self._ak = (self._settings.obs_access_key or "").strip()
        self._sk = (self._settings.obs_secret_key or "").strip()
        self._prefix = (self._settings.obs_prefix or "wanxiang").strip().strip("/")
        self._timeout = float(self._settings.obs_timeout_s)
        self._stats_lock = threading.Lock()
        self._uploads = 0
        self._downloads = 0
        self._deletes = 0
        self._errors = 0

    @property
    def configured(self) -> bool:
        return bool(self._endpoint_host and self._bucket and self._ak and self._sk)

    @property
    def enabled(self) -> bool:
        return bool(self._settings.obs_enabled and self.configured)

    def _full_key(self, relative_key: str) -> str:
        cleaned = relative_key.strip().lstrip("/")
        return f"{self._prefix}/{cleaned}" if self._prefix else cleaned

    def _object_url(self, full_key: str) -> str:
        encoded = quote(full_key.lstrip("/"), safe="/-_.~")
        base = f"{self._scheme}://{self._bucket}.{self._endpoint_host}"
        return f"{base}/{encoded}" if encoded else f"{base}/"

    def _headers(
        self,
        method: str,
        full_key: str,
        *,
        content_type: str = "",
        content_md5: str = "",
    ) -> dict[str, str]:
        date_gmt = email.utils.formatdate(usegmt=True)
        auth = _sign_obs_v1(
            access_key=self._ak,
            secret_key=self._sk,
            method=method,
            bucket=self._bucket,
            object_key=full_key,
            date_gmt=date_gmt,
            content_type=content_type,
            content_md5=content_md5,
        )
        headers = {
            "Date": date_gmt,
            "Authorization": auth,
        }
        if content_type:
            headers["Content-Type"] = content_type
        if content_md5:
            headers["Content-MD5"] = content_md5
        return headers

    def put_bytes(
        self,
        relative_key: str,
        data: bytes,
        *,
        content_type: str = "application/octet-stream",
    ) -> bool:
        """上传字节数据到 OBS；未启用或网络异常时记录告警并返回 False。"""

        if not self.enabled:
            return False
        full_key = self._full_key(relative_key)
        md5_b64 = base64.b64encode(hashlib.md5(data).digest()).decode("ascii")
        headers = self._headers("PUT", full_key, content_type=content_type, content_md5=md5_b64)
        try:
            with httpx.Client(timeout=self._timeout) as client:
                resp = client.put(self._object_url(full_key), content=data, headers=headers)
            if 200 <= resp.status_code < 300:
                with self._stats_lock:
                    self._uploads += 1
                return True
            with self._stats_lock:
                self._errors += 1
            logger.warning("OBS 上传失败 key=%s status=%d", full_key, resp.status_code)
            return False
        except Exception as exc:  # noqa: BLE001
            with self._stats_lock:
                self._errors += 1
            logger.warning("OBS 上传异常 key=%s err=%s", full_key, type(exc).__name__)
            return False

    def put_file(
        self,
        relative_key: str,
        local_path: Path,
        *,
        content_type: str | None = None,
    ) -> bool:
        """读取本地文件并同步上传到 OBS。"""

        if not self.enabled or not local_path.exists():
            return False
        guessed = content_type or mimetypes.guess_type(local_path.name)[0] or "application/octet-stream"
        try:
            data = local_path.read_bytes()
        except OSError as exc:
            logger.warning("OBS 读取本地文件失败 path=%s err=%s", local_path.name, type(exc).__name__)
            return False
        return self.put_bytes(relative_key, data, content_type=guessed)

    def get_bytes(self, relative_key: str) -> bytes | None:
        """从 OBS 下载对象字节；不存在或失败返回 None。"""

        if not self.enabled:
            return None
        full_key = self._full_key(relative_key)
        headers = self._headers("GET", full_key)
        try:
            with httpx.Client(timeout=self._timeout) as client:
                resp = client.get(self._object_url(full_key), headers=headers)
            if resp.status_code == 200:
                with self._stats_lock:
                    self._downloads += 1
                return resp.content
            if resp.status_code != 404:
                with self._stats_lock:
                    self._errors += 1
                logger.warning("OBS 下载失败 key=%s status=%d", full_key, resp.status_code)
            return None
        except Exception as exc:  # noqa: BLE001
            with self._stats_lock:
                self._errors += 1
            logger.warning("OBS 下载异常 key=%s err=%s", full_key, type(exc).__name__)
            return None

    def delete_object(self, relative_key: str) -> bool:
        """删除单个 OBS 对象（404 视为已删除）。"""

        if not self.enabled:
            return False
        full_key = self._full_key(relative_key)
        headers = self._headers("DELETE", full_key)
        try:
            with httpx.Client(timeout=self._timeout) as client:
                resp = client.delete(self._object_url(full_key), headers=headers)
            if resp.status_code in (200, 204, 404):
                with self._stats_lock:
                    self._deletes += 1
                return True
            with self._stats_lock:
                self._errors += 1
            logger.warning("OBS 删除失败 key=%s status=%d", full_key, resp.status_code)
            return False
        except Exception as exc:  # noqa: BLE001
            with self._stats_lock:
                self._errors += 1
            logger.warning("OBS 删除异常 key=%s err=%s", full_key, type(exc).__name__)
            return False

    def delete_prefix(self, relative_prefix: str) -> int:
        """按前缀列举并逐个删除 OBS 对象（用于级联清理已删除材料）。"""

        if not self.enabled:
            return 0
        full_prefix = self._full_key(relative_prefix)
        headers = self._headers("GET", "")
        url = f"{self._scheme}://{self._bucket}.{self._endpoint_host}/"
        deleted = 0
        try:
            with httpx.Client(timeout=self._timeout) as client:
                resp = client.get(url, params={"prefix": full_prefix, "max-keys": "200"}, headers=headers)
            if resp.status_code != 200:
                return 0
            root = ET.fromstring(resp.text)
            for elem in root.iter():
                if elem.tag.endswith("}Key") or elem.tag == "Key":
                    key_text = (elem.text or "").strip()
                    if not key_text:
                        continue
                    rel = key_text[len(self._prefix) + 1 :] if self._prefix and key_text.startswith(self._prefix + "/") else key_text
                    if self.delete_object(rel):
                        deleted += 1
        except Exception as exc:  # noqa: BLE001
            with self._stats_lock:
                self._errors += 1
            logger.warning("OBS 前缀清理异常 prefix=%s err=%s", full_prefix, type(exc).__name__)
        return deleted

    def health_check(self) -> dict[str, Any]:
        """只读脱敏探活：对桶执行 ``HEAD /``，绝不返回 AK/SK。"""

        with self._stats_lock:
            uploads, downloads, deletes, errors = (
                self._uploads,
                self._downloads,
                self._deletes,
                self._errors,
            )
        base: dict[str, Any] = {
            "provider": "huaweicloud_obs",
            "configured": self.configured,
            "enabled": self.enabled,
            "connected": False,
            "bucket": self._bucket if self._bucket else None,
            "endpoint": f"{self._scheme}://{self._endpoint_host}" if self._endpoint_host else None,
            "prefix": self._prefix,
            "latency_ms": None,
            "uploads": uploads,
            "downloads": downloads,
            "deletes": deletes,
            "errors": errors,
        }
        if not self.enabled:
            return base
        started = time.perf_counter()
        headers = self._headers("HEAD", "")
        try:
            with httpx.Client(timeout=min(self._timeout, 5.0)) as client:
                resp = client.head(self._object_url(""), headers=headers)
            base["latency_ms"] = round((time.perf_counter() - started) * 1000.0, 2)
            base["connected"] = resp.status_code == 200
            if resp.status_code != 200:
                base["status_code"] = resp.status_code
        except Exception as exc:  # noqa: BLE001
            base["connected"] = False
            base["reason"] = type(exc).__name__
        return base


def get_obs_client() -> ObsStorageClient:
    """获取进程内单例华为云 OBS 客户端。"""

    global _OBS_SINGLETON
    if _OBS_SINGLETON is None:
        with _OBS_LOCK:
            if _OBS_SINGLETON is None:
                _OBS_SINGLETON = ObsStorageClient()
    return _OBS_SINGLETON


def reset_obs_client() -> None:
    """测试或配置变更时重置单例缓存。"""

    global _OBS_SINGLETON
    with _OBS_LOCK:
        _OBS_SINGLETON = None


__all__ = ["ObsStorageClient", "get_obs_client", "reset_obs_client"]
