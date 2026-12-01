"""注册邮箱验证码测试（有效期、重发节流、尝试上限、一次性作废）。

每个用例使用独立临时 SQLite 库并走真实 FastAPI 栈；Brevo 发送被替换为
内存捕获，测试既不会联网，也不会把真实验证码写进日志。
"""

from __future__ import annotations

import os
import smtplib
import tempfile
from datetime import timedelta
from pathlib import Path
from typing import Any, Iterator
from uuid import uuid4

import pytest
from sqlalchemy import select

# 必须在导入 ``app.main`` 之前固定测试数据库与空邮件通道配置，
# 避免本机 backend/.env 里的真实 SMTP/Brevo 凭据在测试期意外联网发信。
_TMP_DIR = Path(tempfile.mkdtemp(prefix="xiangsheng-email-code-"))
os.environ["DATABASE_URL"] = "sqlite:///" + (_TMP_DIR / "bootstrap.db").as_posix()
os.environ["SESSION_COOKIE_SECURE"] = "false"
os.environ["ENFORCE_CSRF"] = "true"
os.environ["AUTH_COOKIE_NAME"] = "xs_auth"
os.environ["BREVO_API_KEY"] = ""
os.environ["BREVO_SENDER_EMAIL"] = ""
os.environ["MAIL_PROVIDER"] = "auto"
os.environ["SMTP_HOST"] = ""
os.environ["SMTP_USERNAME"] = ""
os.environ["SMTP_PASSWORD"] = ""
os.environ["SMTP_SENDER_EMAIL"] = ""

from fastapi.testclient import TestClient  # noqa: E402

from app.accounts import verification  # noqa: E402
from app.accounts.verification import (  # noqa: E402
    EmailDeliveryError,
    build_brevo_payload,
    build_smtp_message,
    consume_registration_code,
)
from app.db import account_models as am  # noqa: E402
from app.db.session import get_engine, reset_engine_cache, session_scope  # noqa: E402
from app.main import create_app  # noqa: E402
from app.schemas.errors import ApiError, ErrorCode  # noqa: E402
from app.settings import get_settings  # noqa: E402

get_settings.cache_clear()
reset_engine_cache()

PASSWORD = "example-password-2026"
#: 真实发送函数；「未配置 Brevo」用例需要临时恢复它。
REAL_SENDER = verification.send_verification_code_email
#: 验证码捕获：规范化邮箱 → 明文验证码。
_CODES: dict[str, str] = {}


@pytest.fixture(autouse=True)
def _capture_verification_codes(monkeypatch: pytest.MonkeyPatch) -> None:
    _CODES.clear()

    def _capture(*, email: str, code: str, ttl_seconds: int) -> None:
        _CODES[email.strip().casefold()] = code

    monkeypatch.setattr(verification, "send_verification_code_email", _capture)


@pytest.fixture()
def client() -> Iterator[TestClient]:
    db_path = _TMP_DIR / f"email-code-{uuid4().hex}.db"
    os.environ["DATABASE_URL"] = "sqlite:///" + db_path.as_posix()
    get_settings.cache_clear()
    reset_engine_cache()

    app = create_app()
    try:
        with TestClient(app) as test_client:
            yield test_client
    finally:
        get_engine().dispose()
        get_settings.cache_clear()
        reset_engine_cache()
        try:
            db_path.unlink(missing_ok=True)
        except OSError:  # pragma: no cover - 句柄延迟释放时交给临时目录清理
            pass


def send_code(client: TestClient, email: str = "a@example.com") -> Any:
    return client.post("/api/v1/auth/register/code", json={"email": email})


def register(
    client: TestClient,
    *,
    email: str = "a@example.com",
    username: str | None = None,
    code: str | None = None,
) -> Any:
    return client.post(
        "/api/v1/auth/register",
        json={
            "username": username or f"user_{uuid4().hex[:8]}",
            "email": email,
            "password": PASSWORD,
            "verification_code": code if code is not None else _CODES[email.strip().casefold()],
        },
    )


def code_rows() -> list[am.EmailVerificationCodeRecord]:
    with session_scope() as db:
        return list(
            db.execute(
                select(am.EmailVerificationCodeRecord).order_by(
                    am.EmailVerificationCodeRecord.created_at
                )
            ).scalars()
        )


def test_send_code_returns_policy_and_stores_only_a_hash(client: TestClient) -> None:
    response = send_code(client, "Alice@Example.com")

    assert response.status_code == 200
    data = response.json()["data"]
    assert data == {
        "email": "Alice@Example.com",
        "expires_in_seconds": 300,
        "resend_after_seconds": 60,
    }
    code = _CODES["alice@example.com"]
    assert code.isdigit() and len(code) == 6
    # 响应体不得回显验证码。
    assert code not in response.text

    rows = code_rows()
    assert len(rows) == 1
    row = rows[0]
    assert row.id.startswith("evc_")
    assert row.email == "alice@example.com"
    assert row.purpose == "register"
    assert row.code_hash != code
    assert len(row.code_hash) == 64
    assert row.attempts == 0
    assert row.consumed_at is None
    assert (row.expires_at - row.created_at).total_seconds() == 300


def test_registration_with_correct_code_marks_email_verified(client: TestClient) -> None:
    assert send_code(client).status_code == 200

    response = register(client, username="alice")

    assert response.status_code == 201, response.text
    assert response.json()["data"]["email_verification"] == "verified"
    with session_scope() as db:
        identity = db.execute(
            select(am.LoginIdentityRecord).where(
                am.LoginIdentityRecord.provider == "email",
                am.LoginIdentityRecord.identifier == "a@example.com",
            )
        ).scalars().one()
        assert identity.verified_at is not None
    assert code_rows()[0].consumed_at is not None


def test_second_send_within_60_seconds_is_rate_limited(client: TestClient) -> None:
    assert send_code(client).status_code == 200

    response = send_code(client)

    assert response.status_code == 429
    error = response.json()["error"]
    assert error["code"] == "RATE_LIMITED"
    retry_after = error["details"]["retry_after_seconds"]
    assert 1 <= retry_after <= 60
    assert len(code_rows()) == 1


def test_resend_after_interval_replaces_the_previous_code(client: TestClient) -> None:
    assert send_code(client).status_code == 200
    old_code = _CODES["a@example.com"]
    with session_scope() as db:
        row = db.execute(select(am.EmailVerificationCodeRecord)).scalars().one()
        row.created_at = am.utc_now() - timedelta(seconds=61)

    assert send_code(client).status_code == 200
    new_code = _CODES["a@example.com"]
    assert len(code_rows()) == 2

    stale = register(client, username="alice", code=old_code)
    assert stale.status_code == 422
    assert stale.json()["error"]["details"]["field"] == "verification_code"

    accepted = register(client, username="alice", code=new_code)
    assert accepted.status_code == 201, accepted.text


def test_wrong_code_counts_down_and_fifth_attempt_locks(client: TestClient) -> None:
    assert send_code(client).status_code == 200
    correct = _CODES["a@example.com"]

    for remaining in range(4, 0, -1):
        response = register(client, code="000000")
        assert response.status_code == 422
        error = response.json()["error"]
        assert error["details"]["attempts_left"] == remaining
        assert f"还可尝试 {remaining} 次" in error["message"]

    locked = register(client, code="000000")
    assert locked.status_code == 429
    assert locked.json()["error"]["code"] == "RATE_LIMITED"

    # 尝试次数超限后，即使输入正确验证码也不能继续。
    after_lock = register(client, code=correct)
    assert after_lock.status_code == 422
    assert "已失效" in after_lock.json()["error"]["message"]
    row = code_rows()[0]
    assert row.attempts == 5
    assert row.consumed_at is not None


def test_expired_code_is_rejected_and_consumed(client: TestClient) -> None:
    assert send_code(client).status_code == 200
    code = _CODES["a@example.com"]
    with session_scope() as db:
        row = db.execute(select(am.EmailVerificationCodeRecord)).scalars().one()
        row.expires_at = am.utc_now() - timedelta(seconds=1)

    response = register(client, code=code)

    assert response.status_code == 422
    assert "已过期" in response.json()["error"]["message"]
    assert code_rows()[0].consumed_at is not None


def test_successful_code_cannot_be_reused(client: TestClient) -> None:
    assert send_code(client).status_code == 200
    code = _CODES["a@example.com"]
    assert register(client).status_code == 201

    with session_scope() as db:
        with pytest.raises(ApiError) as info:
            consume_registration_code(db, email="a@example.com", code=code)

    assert info.value.code == ErrorCode.MISSING_FIELD
    assert "已失效" in info.value.message


def test_code_is_bound_to_the_requested_email(client: TestClient) -> None:
    assert send_code(client, "a@example.com").status_code == 200
    code = _CODES["a@example.com"]

    response = register(client, email="b@example.com", code=code)

    assert response.status_code == 422
    assert "请先获取邮箱验证码" in response.json()["error"]["message"]


def test_send_code_to_registered_email_returns_409(client: TestClient) -> None:
    assert send_code(client).status_code == 200
    assert register(client).status_code == 201

    response = send_code(client)

    assert response.status_code == 409
    assert response.json()["error"]["code"] == "EMAIL_ALREADY_REGISTERED"


def test_missing_mail_config_returns_503_and_allows_immediate_retry(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    # 临时恢复真实发送函数：测试环境未配置任何邮件通道凭据，必然发送失败。
    monkeypatch.setattr(verification, "send_verification_code_email", REAL_SENDER)

    failed = send_code(client)

    assert failed.status_code == 503
    assert failed.json()["error"]["code"] == "MODEL_UNAVAILABLE"
    assert code_rows()[0].consumed_at is not None

    # 发送失败不应把用户锁在 60 秒重发节流里。
    def _capture(*, email: str, code: str, ttl_seconds: int) -> None:
        _CODES[email.strip().casefold()] = code

    monkeypatch.setattr(verification, "send_verification_code_email", _capture)
    assert send_code(client).status_code == 200


def test_send_code_rejects_invalid_email_and_foreign_origin(client: TestClient) -> None:
    invalid = send_code(client, "not-an-email")
    assert invalid.status_code == 422
    assert invalid.json()["error"]["code"] == "MISSING_FIELD"

    foreign = client.post(
        "/api/v1/auth/register/code",
        headers={"Origin": "https://evil.example.com"},
        json={"email": "a@example.com"},
    )
    assert foreign.status_code == 422
    assert code_rows() == []


def test_register_requires_six_digit_verification_code(client: TestClient) -> None:
    response = client.post(
        "/api/v1/auth/register",
        json={"username": "alice", "email": "a@example.com", "password": PASSWORD},
    )

    assert response.status_code == 422
    assert response.json()["error"]["code"] == "MISSING_FIELD"


def test_brevo_payload_contains_sender_recipient_and_ttl() -> None:
    payload = build_brevo_payload(
        recipient="alice@example.com",
        code="123456",
        sender_email="noreply@example.com",
        sender_name="万象",
        ttl_seconds=300,
    )

    assert payload["sender"] == {"name": "万象", "email": "noreply@example.com"}
    assert payload["to"] == [{"email": "alice@example.com"}]
    assert "123456" in payload["htmlContent"]
    assert "123456" in payload["textContent"]
    assert "5 分钟" in payload["textContent"]
    assert payload["subject"] == "万象账号注册验证码"


# ---------------------------------------------------------------------------
# 标准 SMTP 通道（163/QQ/189 等国内免费邮箱授权码登录）
# ---------------------------------------------------------------------------


class _FakeSMTPClient:
    """内存版 SMTP/SMTP_SSL 替身：捕获连接参数、登录与发信，不产生任何网络流量。"""

    instances: list["_FakeSMTPClient"] = []
    login_error: Exception | None = None

    def __init__(self, host: str, port: int, timeout: float | None = None) -> None:
        self.host = host
        self.port = port
        self.timeout = timeout
        self.ehlo_count = 0
        self.starttls_count = 0
        self.logins: list[tuple[str, str]] = []
        self.sent: list[tuple[Any, str, list[str]]] = []
        type(self).instances.append(self)

    def __enter__(self) -> "_FakeSMTPClient":
        return self

    def __exit__(self, *exc: object) -> bool:
        return False

    def ehlo(self) -> None:
        self.ehlo_count += 1

    def starttls(self) -> None:
        self.starttls_count += 1

    def login(self, username: str, password: str) -> None:
        if type(self).login_error is not None:
            raise type(self).login_error
        self.logins.append((username, password))

    def send_message(self, message: Any, from_addr: str, to_addrs: list[str]) -> None:
        self.sent.append((message, from_addr, to_addrs))


@pytest.fixture()
def fake_smtp(monkeypatch: pytest.MonkeyPatch) -> type[_FakeSMTPClient]:
    _FakeSMTPClient.instances = []
    _FakeSMTPClient.login_error = None
    monkeypatch.setattr(smtplib, "SMTP_SSL", _FakeSMTPClient)
    monkeypatch.setattr(smtplib, "SMTP", _FakeSMTPClient)
    return _FakeSMTPClient


@pytest.fixture()
def smtp_configured(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    monkeypatch.setenv("SMTP_HOST", "smtp.163.com")
    monkeypatch.setenv("SMTP_PORT", "465")
    monkeypatch.setenv("SMTP_USERNAME", "wanxiang_test@163.com")
    monkeypatch.setenv("SMTP_PASSWORD", "test-auth-code")
    monkeypatch.setenv("SMTP_SENDER_EMAIL", "")
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


def _restore_real_sender(monkeypatch: pytest.MonkeyPatch) -> None:
    # autouse fixture 已把发送函数替换为内存捕获；测真实通道时需先还原。
    monkeypatch.setattr(verification, "send_verification_code_email", REAL_SENDER)


def test_build_smtp_message_contains_subject_sender_recipient_and_code() -> None:
    message = build_smtp_message(
        recipient="alice@example.com",
        code="123456",
        sender_email="wanxiang_test@163.com",
        sender_name="万象 WANXIANG",
        ttl_seconds=300,
    )

    assert message["Subject"] == "万象账号注册验证码"
    assert message["To"] == "alice@example.com"
    assert "wanxiang_test@163.com" in message["From"]
    assert "万象 WANXIANG" in message["From"]
    # multipart/alternative 同时携带纯文本与 HTML，且都包含验证码与有效期说明。
    plain = message.get_body(("plain",)).get_content()
    html_part = message.get_body(("html",)).get_content()
    assert "123456" in plain and "5 分钟" in plain
    assert "123456" in html_part
    # 中文主题与发件人昵称序列化时必须按 RFC 2047 编码，不能裸输出非 ASCII 字节。
    serialized = message.as_string()
    serialized.encode("ascii")
    assert "=?utf-8?" in serialized.lower()


def test_smtp_ssl_channel_logs_in_and_sends_with_username_fallback(
    fake_smtp: type[_FakeSMTPClient], smtp_configured: None
) -> None:
    verification._send_via_smtp(email="alice@example.com", code="123456", ttl_seconds=300)

    assert len(fake_smtp.instances) == 1
    conn = fake_smtp.instances[0]
    assert conn.host == "smtp.163.com"
    assert conn.port == 465
    # SSL 直连不得再走 ehlo/starttls 升级流程。
    assert conn.starttls_count == 0
    assert conn.logins == [("wanxiang_test@163.com", "test-auth-code")]
    assert len(conn.sent) == 1
    _, from_addr, to_addrs = conn.sent[0]
    # SMTP_SENDER_EMAIL 留空时回退为登录账号（国内邮箱的强制一致性要求）。
    assert from_addr == "wanxiang_test@163.com"
    assert to_addrs == ["alice@example.com"]


def test_smtp_starttls_channel_used_when_ssl_disabled(
    fake_smtp: type[_FakeSMTPClient], smtp_configured: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("SMTP_USE_SSL", "false")
    monkeypatch.setenv("SMTP_PORT", "587")
    get_settings.cache_clear()

    verification._send_via_smtp(email="alice@example.com", code="123456", ttl_seconds=300)

    conn = fake_smtp.instances[0]
    assert conn.port == 587
    assert conn.starttls_count == 1
    assert conn.ehlo_count >= 1
    assert conn.logins == [("wanxiang_test@163.com", "test-auth-code")]


def test_smtp_authentication_failure_raises_delivery_error(
    fake_smtp: type[_FakeSMTPClient], smtp_configured: None
) -> None:
    fake_smtp.login_error = smtplib.SMTPAuthenticationError(535, b"Error: authentication failed")

    with pytest.raises(EmailDeliveryError):
        verification._send_via_smtp(email="alice@example.com", code="123456", ttl_seconds=300)


def test_smtp_missing_credentials_raises_not_configured(
    fake_smtp: type[_FakeSMTPClient], monkeypatch: pytest.MonkeyPatch
) -> None:
    # 只配置主机、不配置账号与授权码：明确报未配置，且不建立任何连接。
    monkeypatch.setenv("SMTP_HOST", "smtp.163.com")
    get_settings.cache_clear()
    try:
        with pytest.raises(EmailDeliveryError, match="未配置"):
            verification._send_via_smtp(email="alice@example.com", code="123456", ttl_seconds=300)
    finally:
        get_settings.cache_clear()
    assert fake_smtp.instances == []


def test_auto_provider_prefers_smtp_when_both_channels_configured(
    fake_smtp: type[_FakeSMTPClient], smtp_configured: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("BREVO_API_KEY", "brevo-key-x")
    monkeypatch.setenv("BREVO_SENDER_EMAIL", "noreply@brevo.example.com")
    get_settings.cache_clear()
    _restore_real_sender(monkeypatch)

    verification.send_verification_code_email(email="alice@example.com", code="123456", ttl_seconds=300)

    assert len(fake_smtp.instances) == 1
    assert fake_smtp.instances[0].sent, "auto 模式下 SMTP 已配置时必须优先走 SMTP"


def test_forced_brevo_provider_ignores_smtp_config(
    fake_smtp: type[_FakeSMTPClient], smtp_configured: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("MAIL_PROVIDER", "brevo")
    get_settings.cache_clear()
    _restore_real_sender(monkeypatch)

    # Brevo 凭据未配置：强制 brevo 时必须报 Brevo 未配置，且不得触碰 SMTP。
    with pytest.raises(EmailDeliveryError):
        verification.send_verification_code_email(
            email="alice@example.com", code="123456", ttl_seconds=300
        )
    assert fake_smtp.instances == []


def test_auto_provider_without_any_config_raises_not_configured(monkeypatch: pytest.MonkeyPatch) -> None:
    get_settings.cache_clear()
    _restore_real_sender(monkeypatch)
    try:
        with pytest.raises(EmailDeliveryError, match="未配置"):
            verification.send_verification_code_email(
                email="alice@example.com", code="123456", ttl_seconds=300
            )
    finally:
        get_settings.cache_clear()


def test_smtp_send_failure_at_api_returns_503_and_allows_retry(
    client: TestClient,
    fake_smtp: type[_FakeSMTPClient],
    smtp_configured: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _restore_real_sender(monkeypatch)
    fake_smtp.login_error = smtplib.SMTPAuthenticationError(535, b"denied")

    failed = send_code(client)

    assert failed.status_code == 503
    assert failed.json()["error"]["code"] == "MODEL_UNAVAILABLE"
    assert code_rows()[0].consumed_at is not None

    # 鉴权恢复后立即允许重发（不被 60 秒重发节流锁住）。
    def _capture(*, email: str, code: str, ttl_seconds: int) -> None:
        _CODES[email.strip().casefold()] = code

    monkeypatch.setattr(verification, "send_verification_code_email", _capture)
    assert send_code(client).status_code == 200
