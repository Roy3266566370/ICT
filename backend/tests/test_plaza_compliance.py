"""P0 作品广场合规闭环：发布拦截、举报、自动隐藏与管理员处置。"""

from __future__ import annotations

import copy
import json

from fastapi.testclient import TestClient

from app.db.models import PlazaReportRecord
from app.db.session import session_scope
from app.settings import get_settings

from .test_plaza import _account
from .test_workshop import DOC, _create, _h, _session, owner, guest, app  # noqa: F401


def _publish(owner: TestClient, name: str, *, options: dict | None = None, doc: dict | None = None) -> tuple[str, str, dict]:
    owner.cookies.clear()
    session = _session(owner)
    work = _create(owner, session, doc)
    _account(owner, name)
    payload = {"subject": "physics", "summary": "合规测试作品", **(options or {})}
    response = owner.post(f"/api/v1/works/{work['work_id']}/publish", headers=_h(session), json=payload)
    return work["work_id"], response.status_code, response.json()


def test_publish_requires_copyright_declaration(owner):
    _, status, body = _publish(owner, "p0_copyright", options={"copyright_confirmed": False})
    assert status == 400
    assert "原创" in json.dumps(body, ensure_ascii=False)


def test_publish_rejects_sensitive_word_and_script_snapshot(owner):
    _, status, _ = _publish(owner, "p0_sensitive", options={"summary": "包含毒品制作说明", "copyright_confirmed": True})
    assert status == 400

    doc = copy.deepcopy(DOC)
    doc["nodes"] = [{
        "id": "bad", "type": "aiRuleBlock", "x": 10, "y": 10,
        "payload": json.dumps({"code": "function run(){ return fetch('https://evil.example') }"}),
    }]
    _, status, _ = _publish(owner, "p0_fetch", options={"copyright_confirmed": True}, doc=doc)
    assert status == 400

    doc = copy.deepcopy(DOC)
    doc["nodes"][0]["text"] = "<script>alert(1)</script>"
    _, status, _ = _publish(owner, "p0_script", options={"copyright_confirmed": True}, doc=doc)
    assert status == 400


def _report(client: TestClient, item_id: str, session: dict | None = None) -> dict:
    session = session or _session(client)
    response = client.post(
        f"/api/v1/plaza/items/{item_id}/report", headers=_h(session),
        json={"reason": "inappropriate", "detail": "内容需要核查"},
    )
    assert response.status_code in (200, 201), response.text
    return response.json()["data"]


def test_report_dedup_and_auto_hide(owner, guest, app, monkeypatch):
    settings = get_settings()
    monkeypatch.setattr(settings, "plaza_auto_hide_report_threshold", 2)
    _, status, body = _publish(owner, "p0_report_author", options={"copyright_confirmed": True})
    assert status == 201, body
    item_id = body["data"]["plaza_item_id"]

    reporter_session = _session(guest)
    first = _report(guest, item_id, reporter_session)
    duplicate = _report(guest, item_id, reporter_session)
    assert duplicate["report_id"] == first["report_id"]
    with TestClient(app) as other:
        second = _report(other, item_id)
    assert second["report_id"] != first["report_id"]
    assert second["auto_hidden"] is True

    with session_scope() as db:
        rows = list(db.query(PlazaReportRecord).filter_by(plaza_item_id=item_id))
    assert len(rows) == 2
    share_id = body["data"]["share_id"]
    assert guest.get(f"/api/v1/plaza/shares/{share_id}").status_code == 404


def test_admin_takedown_marks_reports_and_hides_item(owner, guest, monkeypatch):
    settings = get_settings()
    monkeypatch.setattr(settings, "plaza_admin_token", "test-admin-token")
    _, status, body = _publish(owner, "p0_admin_author", options={"copyright_confirmed": True})
    assert status == 201, body
    item_id = body["data"]["plaza_item_id"]
    _report(guest, item_id)

    _account(guest, "p0_not_admin")
    assert guest.post(
        f"/api/v1/plaza/admin/items/{item_id}/takedown", json={"action": "remove", "note": "违规"},
    ).status_code == 403

    response = guest.post(
        f"/api/v1/plaza/admin/items/{item_id}/takedown",
        headers={"X-Admin-Token": "test-admin-token"}, json={"action": "remove", "note": "违规"},
    )
    assert response.status_code == 200, response.text
    assert response.json()["data"]["status"] == "removed"
    assert response.headers.get("Cache-Control") == "private, no-store"
    with session_scope() as db:
        report = db.query(PlazaReportRecord).filter_by(plaza_item_id=item_id).one()
        assert report.status == "resolved_removed"
        assert report.handled_by == "admin_token"
    assert guest.get(f"/api/v1/plaza/shares/{body['data']['share_id']}").status_code == 404


def test_patch_listing_also_enforces_moderation(owner):
    _, status, body = _publish(owner, "p0_patch_author", options={"copyright_confirmed": True})
    assert status == 201, body
    item_id = body["data"]["plaza_item_id"]
    me = owner.get("/api/v1/me").json()["data"]
    auth_headers = {"X-CSRF-Token": me["csrf_token"], "Origin": "http://localhost:5173"}

    assert owner.patch(
        f"/api/v1/plaza/items/{item_id}", headers=auth_headers, json={"title": "包含诈骗话术的标题"},
    ).status_code == 400
    assert owner.patch(
        f"/api/v1/plaza/items/{item_id}", headers=auth_headers, json={"summary": "<script>alert(1)</script>"},
    ).status_code == 400
    ok_res = owner.patch(
        f"/api/v1/plaza/items/{item_id}", headers=auth_headers, json={"title": "更新后的合规抛体实验", "summary": "安全简介"},
    )
    assert ok_res.status_code == 200, ok_res.text


def test_moderation_does_not_false_positive_on_normal_keys_and_window_size(owner):
    from app.plaza_moderation import validate_plaza_submission
    from app.schemas.errors import ApiError
    import pytest

    # 1. 单测直测：含 once/online/oneBased 等普通英文 on* 字段名不会被误杀
    res = validate_plaza_submission(
        title="滑动窗口仿真",
        summary="合法字段测试",
        tags=["408"],
        snapshot={"once": True, "online": False, "oneBased": 1, "onAxis": "x"},
    )
    assert res["passed"] is True

    # 2. 单测直测：真正的 HTML/SVG 内联事件字段 onclick/onerror 仍会被拦截
    with pytest.raises(ApiError):
        validate_plaza_submission(
            title="危险事件字段",
            summary="",
            tags=[],
            snapshot={"nodes": [{"id": "n1", "onclick": "alert(1)"}]},
        )

    # 3. 端到端发布：aiRuleBlock 代码中含 windowSize / documentCount 不被 window/document 误杀
    doc = copy.deepcopy(DOC)
    doc["nodes"] = [{
        "id": "ok_rule",
        "type": "aiRuleBlock",
        "x": 10,
        "y": 10,
        "payload": json.dumps({"code": "function run(input){ const windowSize = input.n + 1; const documentCount = 3; return { out: windowSize * documentCount }; }"}),
    }]
    _, status, body = _publish(owner, "p0_safe_keys", options={"copyright_confirmed": True}, doc=doc)
    assert status == 201, body

    # 4. 端到端发布：真正访问 window.location 依然被拦截
    bad_win_doc = copy.deepcopy(DOC)
    bad_win_doc["nodes"] = [{
        "id": "bad_win",
        "type": "aiRuleBlock",
        "x": 10,
        "y": 10,
        "payload": json.dumps({"code": "function run(){ return window.location.href; }"}),
    }]
    _, status, _ = _publish(owner, "p0_bad_window", options={"copyright_confirmed": True}, doc=bad_win_doc)
    assert status == 400


def test_admin_restore_dismisses_open_reports(owner, guest, app, monkeypatch):
    settings = get_settings()
    monkeypatch.setattr(settings, "plaza_admin_token", "test-admin-token")
    monkeypatch.setattr(settings, "plaza_auto_hide_report_threshold", 2)
    _, status, body = _publish(owner, "p0_restore_author", options={"copyright_confirmed": True})
    assert status == 201, body
    item_id = body["data"]["plaza_item_id"]

    _report(guest, item_id)
    with TestClient(app) as second_guest:
        second = _report(second_guest, item_id)
        assert second["auto_hidden"] is True

    restore_res = guest.post(
        f"/api/v1/plaza/admin/items/{item_id}/takedown",
        headers={"X-Admin-Token": "test-admin-token"},
        json={"action": "restore", "note": "核查无违规，恢复展示"},
    )
    assert restore_res.status_code == 200, restore_res.text
    assert restore_res.json()["data"]["status"] == "published"

    with session_scope() as db:
        rows = list(db.query(PlazaReportRecord).filter_by(plaza_item_id=item_id))
        assert len(rows) == 2
        assert all(row.status == "dismissed" and row.handled_by == "admin_token" for row in rows)

    # 恢复后收到 1 次新举报不会因历史已驳回举报立即再次自动隐藏
    with TestClient(app) as third_guest:
        third = _report(third_guest, item_id)
        assert third["auto_hidden"] is False
