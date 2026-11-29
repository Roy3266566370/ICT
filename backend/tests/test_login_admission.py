from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from types import SimpleNamespace

from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.accounts import rate_limit
from app.db.models import LoginAttemptRecord
from app.schemas.errors import ApiError, ErrorCode


def test_concurrent_admissions_reserve_capacity_until_authentication_finishes(tmp_path, monkeypatch):
    monkeypatch.setattr(rate_limit, "get_settings", lambda: SimpleNamespace(
        auth_login_window_seconds=60,
        auth_login_max_ip_failures=3,
        auth_login_max_identifier_failures=1,
    ))
    engine = create_engine("sqlite:///" + (tmp_path / "attempts.db").as_posix())
    LoginAttemptRecord.__table__.create(engine)
    start = Barrier(4)

    def attempt(index):
        with Session(engine) as db:
            start.wait(timeout=5)
            try:
                return rate_limit.reserve_login_attempt(db, client_ip=f"192.0.2.{index + 1}", identifier="reader")
            except ApiError as error:
                assert error.code == ErrorCode.RATE_LIMITED
                return None

    with ThreadPoolExecutor(max_workers=4) as pool:
        admissions = [value for value in pool.map(attempt, range(4)) if value is not None]
    assert len(admissions) == 1

    with Session(engine) as db:
        rate_limit.finish_login_attempt(db, admissions[0], authenticated=True)
        rate_limit.reserve_login_attempt(db, client_ip="192.0.2.5", identifier="reader")
    engine.dispose()
