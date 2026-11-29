"""登录防爆破滑动窗口限流（双维度：客户端 IP + 规范化登录标识）。

基于共享数据库表 ``login_attempts`` 统计，天然支持多 worker 进程共享状态，
且只存 SHA-256 十六进制摘要，不落盘明文邮箱、用户名或 IP。
"""

from __future__ import annotations

import hashlib
import time
from dataclasses import dataclass

from sqlalchemy import delete, func, select, update
from sqlalchemy.dialects.mysql import insert as mysql_insert
from sqlalchemy.orm import Session

from ..db.models import LoginAttemptRecord
from ..schemas.errors import rate_limited
from ..settings import get_settings

_BUCKET_PREFIX = b"xiangsheng-login-rate-v1:"


def _bucket_hash(dimension: str, raw_value: str) -> str:
    payload = _BUCKET_PREFIX + f"{dimension}:{raw_value}".encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


def normalize_login_identifier_key(identifier: str | None) -> str:
    return (identifier or "").strip().casefold()


def normalize_client_ip(raw_ip: str | None) -> str:
    cleaned = (raw_ip or "").strip()
    return cleaned[:128] if cleaned else "unknown"


@dataclass(frozen=True)
class LoginAdmission:
    row_ids: tuple[int, ...]
    created_epoch: int
    identifier_hash: str


def reserve_login_attempt(
    db: Session,
    *,
    client_ip: str | None,
    identifier: str | None,
    now_epoch: int | None = None,
) -> LoginAdmission:
    """检查并占用本次认证名额，随后在数据库事务外执行密码校验。"""

    settings = get_settings()
    window = int(settings.auth_login_window_seconds)
    now = int(time.time()) if now_epoch is None else int(now_epoch)
    cutoff = now - window

    dialect = db.get_bind().dialect.name
    if dialect in ("mysql", "mariadb"):
        # InnoDB keeps the sentinel row locked until the admission commits.
        lock = mysql_insert(LoginAttemptRecord).values(id=-1, dimension="lock", bucket_hash="", created_epoch=0)
        db.execute(lock.on_duplicate_key_update(id=lock.inserted.id))
    elif dialect == "postgresql":
        db.execute(select(func.pg_advisory_xact_lock(1473962516)))
    # On SQLite the first write takes the transaction's database write lock.
    db.execute(delete(LoginAttemptRecord).where(
        LoginAttemptRecord.id > 0, LoginAttemptRecord.created_epoch <= cutoff,
    ))

    ip_hash = _bucket_hash("ip", normalize_client_ip(client_ip))
    identifier_key = normalize_login_identifier_key(identifier)
    identifier_hash = _bucket_hash("id", identifier_key) if identifier_key else ""
    checks = [("ip", ip_hash, settings.auth_login_max_ip_failures)]
    if identifier_hash:
        checks.append(("id", identifier_hash, settings.auth_login_max_identifier_failures))

    for dim, b_hash, max_failures in checks:
        count, oldest = db.execute(
            select(func.count(LoginAttemptRecord.id), func.min(LoginAttemptRecord.created_epoch)).where(
                LoginAttemptRecord.dimension.in_((dim, dim + "_pending")),
                LoginAttemptRecord.bucket_hash == b_hash,
                LoginAttemptRecord.created_epoch > cutoff,
            )
        ).one()
        if int(count or 0) >= max_failures:
            db.commit()
            earliest = int(oldest) if oldest is not None else now
            retry_after = max(1, earliest + window - now)
            raise rate_limited(
                f"登录尝试过于频繁，请在 {retry_after} 秒后再试",
                retry_after_seconds=retry_after,
            )
    admissions = [
        LoginAttemptRecord(dimension=dim + "_pending", bucket_hash=bucket, created_epoch=now)
        for dim, bucket, _ in checks
    ]
    db.add_all(admissions)
    db.flush()
    reservation = LoginAdmission(tuple(row.id for row in admissions), now, identifier_hash)
    db.commit()
    return reservation


def finish_login_attempt(
    db: Session,
    admission: LoginAdmission,
    *,
    authenticated: bool = False,
    failed: bool = False,
) -> None:
    """确认凭据失败，或释放占用的名额；成功登录仅清除已结束的同账号失败。"""
    own_rows = (
        LoginAttemptRecord.id.in_(admission.row_ids),
        LoginAttemptRecord.created_epoch == admission.created_epoch,
        LoginAttemptRecord.dimension.in_(("ip_pending", "id_pending")),
    )
    if failed:
        db.execute(update(LoginAttemptRecord).where(*own_rows).values(
            dimension=func.substr(LoginAttemptRecord.dimension, 1, 2),
        ))
    else:
        db.execute(delete(LoginAttemptRecord).where(*own_rows))
    if authenticated and admission.identifier_hash:
        _delete_identifier_failures(db, admission.identifier_hash)
    db.commit()


def _delete_identifier_failures(db: Session, bucket_hash: str) -> None:
    db.execute(delete(LoginAttemptRecord).where(
        LoginAttemptRecord.dimension == "id",
        LoginAttemptRecord.bucket_hash == bucket_hash,
    ))


def clear_login_failures(db: Session, *, identifier: str | None) -> None:
    identifier_key = normalize_login_identifier_key(identifier)
    if identifier_key:
        _delete_identifier_failures(db, _bucket_hash("id", identifier_key))
        db.commit()


__all__ = [
    "clear_login_failures",
    "finish_login_attempt",
    "normalize_client_ip",
    "normalize_login_identifier_key",
    "reserve_login_attempt",
]
