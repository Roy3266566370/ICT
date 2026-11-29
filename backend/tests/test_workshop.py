"""定象坊 HTTP 端点集成测试：存取、发布画廊、fork、校验。"""

from __future__ import annotations

import json
import os
import shutil
import tempfile
from pathlib import Path
from typing import Any, Iterator

import pytest

_TMP_DIR = Path(tempfile.mkdtemp(prefix="xiangsheng-workshop-"))
os.environ["DATABASE_URL"] = "sqlite:///" + (_TMP_DIR / "test.db").as_posix()
os.environ["SESSION_COOKIE_SECURE"] = "false"
os.environ["ENFORCE_CSRF"] = "true"

from fastapi.testclient import TestClient  # noqa: E402

from app.db.session import reset_engine_cache  # noqa: E402
from app.settings import get_settings  # noqa: E402

get_settings.cache_clear()
reset_engine_cache()

from app.main import create_app  # noqa: E402


DOC = {
    "version": 1,
    "title": "抛体实验",
    "nodes": [
        {"id": "n1", "type": "projectile", "x": 10, "y": 10, "params": {"v0": 8}},
        {"id": "n2", "type": "trailView", "x": 300, "y": 10, "params": {}},
    ],
    "wires": [{"id": "w1", "from": "n1", "fromPort": "out", "to": "n2", "toPort": "in"}],
    "strokes": [],
    "zoom": 1,
}


def _session(client: TestClient) -> dict[str, Any]:
    resp = client.post("/api/v1/sessions")
    assert resp.status_code == 200, resp.text
    return resp.json()["data"]


def _h(session: dict[str, Any]) -> dict[str, str]:
    return {"X-CSRF-Token": str(session["csrf_token"])}


@pytest.fixture(scope="module")
def app() -> Any:
    return create_app()


@pytest.fixture
def owner(app: Any) -> Iterator[TestClient]:
    with TestClient(app) as client:
        yield client


@pytest.fixture
def guest(app: Any) -> Iterator[TestClient]:
    with TestClient(app) as client:
        yield client


@pytest.fixture(scope="module", autouse=True)
def _cleanup() -> Iterator[None]:
    yield
    shutil.rmtree(_TMP_DIR, ignore_errors=True)


def _create(client: TestClient, session: dict[str, Any] | None = None, doc: dict[str, Any] | None = None) -> dict[str, Any]:
    session = session or _session(client)
    resp = client.post("/api/v1/works", headers=_h(session), json={"document": doc if doc is not None else DOC})
    assert resp.status_code == 201, resp.text
    return resp.json()["data"]


def _patch(client: TestClient, session: dict[str, Any], wid: str, rev: int, doc: dict[str, Any]) -> Any:
    return client.patch(f"/api/v1/works/{wid}", headers=_h(session), json={"expected_revision": rev, "document": doc})


def test_create_list_patch(owner: TestClient) -> None:
    session = _session(owner)
    data = _create(owner, session)
    wid = data["work_id"]
    assert data["document"]["nodes"][0]["type"] == "projectile"

    lst = owner.get("/api/v1/works").json()["data"]["works"]
    assert any(w["work_id"] == wid for w in lst)

    resp = _patch(owner, session, wid, 1, dict(DOC, title="改名"))
    assert resp.status_code == 200, resp.text
    assert resp.json()["data"]["revision"] == 2
    assert _patch(owner, session, wid, 1, dict(DOC)).status_code == 409  # 乐观锁


def test_publish_gallery_fork(owner: TestClient, guest: TestClient) -> None:
    session = _session(owner)
    wid = _create(owner, session)["work_id"]
    pub = owner.post(f"/api/v1/works/{wid}/publish", headers=_h(session))
    assert pub.status_code == 201, pub.text
    sid = pub.json()["data"]["share_id"]

    items = owner.get("/api/v1/work-shares").json()["data"]["items"]
    assert next(i for i in items if i["share_id"] == sid)["can_delete"] is True
    public_items = guest.get("/api/v1/work-shares").json()["data"]["items"]
    assert all(i["share_id"] != sid for i in public_items)

    snap = guest.get(f"/api/v1/work-shares/{sid}")
    assert snap.status_code == 200
    assert snap.json()["data"]["document"]["nodes"]

    gsession = _session(guest)
    fork = guest.post(f"/api/v1/work-shares/{sid}/fork", headers=_h(gsession))
    assert fork.status_code == 201, fork.text
    got = guest.get(f"/api/v1/works/{fork.json()['data']['work_id']}").json()["data"]
    assert got["forked_from_share"] == sid
    assert "改造" in got["document"]["title"]
    item = next(i for i in owner.get("/api/v1/work-shares").json()["data"]["items"] if i["share_id"] == sid)
    assert item["forks"] == 1

    assert guest.delete(f"/api/v1/work-shares/{sid}", headers=_h(gsession)).status_code == 404
    assert owner.delete(f"/api/v1/work-shares/{sid}", headers=_h(session)).status_code == 204
    assert guest.get(f"/api/v1/work-shares/{sid}").status_code == 404
    assert all(i["share_id"] != sid for i in owner.get("/api/v1/work-shares").json()["data"]["items"])
    assert owner.get(f"/api/v1/works/{wid}").status_code == 200


def test_work_share_history_can_be_recovered_and_revoked(owner: TestClient, guest: TestClient) -> None:
    session = _session(owner)
    wid = _create(owner, session)["work_id"]
    pub = owner.post(f"/api/v1/works/{wid}/publish", headers=_h(session))
    assert pub.status_code == 201, pub.text
    sid = pub.json()["data"]["share_id"]

    recovered = owner.get(f"/api/v1/works/{wid}/shares")
    assert recovered.status_code == 200, recovered.text
    shares = recovered.json()["data"]["shares"]
    assert len(shares) == 1
    assert shares[0]["share_id"] == sid
    assert shares[0]["work_id"] == wid

    _session(guest)
    assert guest.get(f"/api/v1/works/{wid}/shares").status_code == 404
    assert owner.delete(f"/api/v1/work-shares/{sid}", headers=_h(session)).status_code == 204
    assert owner.get(f"/api/v1/works/{wid}/shares").json()["data"]["shares"] == []


def test_validation_and_ownership(owner: TestClient, guest: TestClient) -> None:
    session = _session(owner)
    bad = dict(DOC, nodes=[{"id": "x"}], wires=[])
    assert owner.post("/api/v1/works", headers=_h(session), json={"document": bad}).status_code == 422
    dangling = dict(DOC, wires=[{"id": "w9", "from": "n1", "to": "ghost"}])
    data = _create(owner, session, dangling)
    assert data["document"]["wires"] == []
    _session(guest)
    assert guest.get(f"/api/v1/works/{data['work_id']}").status_code == 404


def test_composite_doc_validation(owner: TestClient) -> None:
    """自制积木文档：sub 子图与端口声明通过校验；非法端口被过滤。"""
    doc = {
        "version": 1, "title": "积木", "zoom": 1, "strokes": [],
        "nodes": [
            {"id": "s1", "type": "slider", "x": 0, "y": 0, "params": {"v": 0.5}},
            {
                "id": "c1", "type": "composite", "x": 10, "y": 10, "params": {}, "text": "旋转积木",
                "sub": {
                    "nodes": [
                        {"id": "pi1", "type": "portIn", "x": 0, "y": 0, "params": {}},
                        {"id": "r1", "type": "rotor", "x": 5, "y": 5, "params": {}},
                        {"id": "po1", "type": "portOut", "x": 9, "y": 9, "params": {}},
                    ],
                    "wires": [
                        {"id": "w1", "from": "pi1", "to": "r1", "toPort": "in"},
                        {"id": "w2", "from": "r1", "to": "po1", "toPort": "in"},
                    ],
                    "ports": [
                        {"id": "pi1", "dir": "in", "label": "t", "kind": "scalar"},
                        {"id": "po1", "dir": "out", "label": "M", "kind": "matrix2"},
                        {"id": "ghost", "dir": "out", "label": "x"},  # 非内部节点 → 应被过滤
                    ],
                },
            },
        ],
        "wires": [{"id": "w0", "from": "s1", "to": "c1", "toPort": "pi1"}],
    }
    data = _create(owner, doc=doc)
    sub = data["document"]["nodes"][1]["sub"]
    assert len(sub["nodes"]) == 3 and len(sub["wires"]) == 2
    assert [p["id"] for p in sub["ports"]] == ["pi1", "po1"]


def test_delete_work(owner: TestClient) -> None:
    session = _session(owner)
    wid = _create(owner, session)["work_id"]
    assert owner.delete(f"/api/v1/works/{wid}", headers=_h(session)).status_code == 204
    assert owner.get(f"/api/v1/works/{wid}").status_code == 404


def test_408_pipeline_round_trips_through_share_and_fork(owner: TestClient, guest: TestClient) -> None:
    document = dict(
        DOC,
        nodes=[
            {"id": "n1", "type": "lab408Stage", "payload": "cacheSimLab/source",
             "text": "0x1000 0x2000", "x": 10, "y": 10, "params": {}},
            {"id": "n2", "type": "composite", "x": 300, "y": 10, "params": {},
             "sub": {
                 "nodes": [
                     {"id": "pi", "type": "portIn", "x": 0, "y": 0, "params": {}},
                     {"id": "n3", "type": "lab408Stage", "payload": "cacheSimLab/translation",
                      "text": "1=8\n2=9", "x": 100, "y": 0, "params": {"entries": 4}},
                 ],
                 "wires": [{"id": "inside", "from": "pi", "to": "n3", "toPort": "in"}],
                 "ports": [{"id": "pi", "dir": "in", "label": "CPU 访存流", "kind": "lab408Data"}],
             }},
        ],
        wires=[{"id": "w1", "from": "n1", "fromPort": "out", "to": "n2", "toPort": "pi"}],
        panel={"view_node_ids": ["n2"], "exposed_params": []},
    )
    session = _session(owner)
    created = _create(owner, session, document)
    work_id = created["work_id"]
    saved = created["document"]
    assert saved["nodes"][1]["sub"]["ports"][0]["kind"] == "lab408Data"
    assert saved["nodes"][0]["payload"] == "cacheSimLab/source"
    assert saved["panel"]["view_node_ids"] == ["n2"]

    publish = owner.post(f"/api/v1/works/{work_id}/publish", headers=_h(session))
    assert publish.status_code == 201
    share_id = publish.json()["data"]["share_id"]
    changed = dict(document, nodes=[dict(document["nodes"][0], text="0x4000"), document["nodes"][1]])
    assert _patch(owner, session, work_id, 1, changed).status_code == 200
    assert guest.get(f"/api/v1/work-shares/{share_id}").json()["data"]["document"] == saved

    fork = guest.post(f"/api/v1/work-shares/{share_id}/fork", headers=_h(_session(guest)))
    assert fork.status_code == 201
    fork_id = fork.json()["data"]["work_id"]
    forked = guest.get(f"/api/v1/works/{fork_id}").json()["data"]["document"]
    assert forked["nodes"] == saved["nodes"]
    assert forked["wires"] == saved["wires"]


def test_panel_contract_validation(owner: TestClient) -> None:
    session = _session(owner)
    doc = dict(
        DOC,
        panel={
            "title": "抛体面板",
            "view_node_ids": ["n2"],
            "exposed_params": [
                {"node_id": "n1", "param_key": "v0", "label": "初速度", "min": 1, "max": 30, "step": 1},
                {"node_id": "n1", "param_key": "bad", "label": "非法范围", "min": 10, "max": 5},
            ],
            "read_only_layout": True,
        },
    )
    created = _create(owner, session, doc)
    panel = created["document"]["panel"]
    assert panel["title"] == "抛体面板"
    assert panel["view_node_ids"] == ["n2"]
    assert len(panel["exposed_params"]) == 1
    assert panel["exposed_params"][0]["max"] == 30
    assert panel["read_only_layout"] is True

    # 显式传入 panel=None 不报错，且不持久化空字段
    cleared = _create(owner, session, dict(DOC, panel=None))
    assert "panel" not in cleared["document"]


def test_free_canvas_block_kinds_round_trip(owner: TestClient) -> None:
    session = _session(owner)
    document = {
        "version": 1,
        "title": "办公 · 物理 · 408 · 深度学习积木",
        "nodes": [
            {"id": "biz", "type": "bizTableSource", "x": 10, "y": 10, "params": {"sample": 1}},
            {"id": "wf", "type": "bizWaterfallView", "x": 330, "y": 10, "params": {}},
            {"id": "field", "type": "emFieldSource", "x": 10, "y": 240, "params": {"count": 2}},
            {"id": "fv", "type": "emFieldView", "x": 330, "y": 240, "params": {}},
            {"id": "arr", "type": "arraySource", "x": 10, "y": 470, "params": {"length": 8}},
            {"id": "sort", "type": "sortCompareView", "x": 330, "y": 470, "params": {}},
            {"id": "loss", "type": "lossProbeOp", "x": 10, "y": 700, "params": {}},
            {"id": "lora", "type": "loraAdapterOp", "x": 330, "y": 700, "params": {}},
            {"id": "ai", "type": "aiRuleBlock", "x": 10, "y": 930, "params": {"a": 1},
             "payload": json.dumps({"version": 1, "prompt": "测试规则", "title": "测试", "summary": "",
                                    "controls": [], "preferredView": "chart",
                                    "code": "function run(){ return { data: {}, frames: [{ title: '1', summary: '1' }] }; }"})},
            {"id": "stage", "type": "universalStageView", "x": 330, "y": 930, "params": {}},
            {"id": "comp", "type": "composite", "x": 650, "y": 700, "params": {},
             "sub": {
                 "nodes": [
                     {"id": "pi", "type": "portIn", "x": 0, "y": 0, "params": {}},
                     {"id": "po", "type": "portOut", "x": 120, "y": 0, "params": {}},
                 ],
                 "wires": [{"id": "inner", "from": "pi", "to": "po"}],
                 "ports": [
                     {"id": "pi", "dir": "in", "label": "序列", "kind": "series"},
                     {"id": "po", "dir": "out", "label": "序列", "kind": "series"},
                 ],
             }},
        ],
        "wires": [
            {"id": "w1", "from": "biz", "to": "wf", "toPort": "in"},
            {"id": "w2", "from": "field", "to": "fv", "toPort": "in"},
            {"id": "w3", "from": "arr", "to": "sort", "toPort": "in"},
            {"id": "w4", "from": "loss", "to": "lora", "toPort": "in"},
            {"id": "w5", "from": "ai", "to": "stage", "toPort": "in"},
        ],
        "strokes": [],
        "zoom": 0.9,
    }
    created = _create(owner, session, document)
    saved = created["document"]
    assert [node["type"] for node in saved["nodes"]] == [
        "bizTableSource", "bizWaterfallView", "emFieldSource", "emFieldView",
        "arraySource", "sortCompareView", "lossProbeOp", "loraAdapterOp", "aiRuleBlock", "universalStageView", "composite",
    ]
    assert saved["nodes"][-1]["sub"]["ports"][0]["kind"] == "series"
    assert "function run" in saved["nodes"][-3]["payload"]
    assert len(saved["wires"]) == 5
    fetched = owner.get(f"/api/v1/works/{created['work_id']}")
    assert fetched.status_code == 200
    assert fetched.json()["data"]["document"]["nodes"][0]["type"] == "bizTableSource"


def test_calculus_field_ports_round_trip(owner: TestClient) -> None:
    ports = [
        {"id": "density", "dir": "in", "label": "圆盘密度", "kind": "function2d"},
        {"id": "field", "dir": "out", "label": "向量场", "kind": "vectorFunction2d"},
    ]
    document = {
        "version": 1, "title": "场积木", "zoom": 1, "wires": [], "strokes": [],
        "nodes": [{
            "id": "block", "type": "composite", "x": 0, "y": 0, "params": {},
            "sub": {
                "nodes": [
                    {"id": "density", "type": "portIn", "x": 0, "y": 0, "params": {}},
                    {"id": "field", "type": "portOut", "x": 100, "y": 0, "params": {}},
                ],
                "wires": [], "ports": ports,
            },
        }],
    }
    created = _create(owner, doc=document)
    fetched = owner.get(f"/api/v1/works/{created['work_id']}")
    assert fetched.status_code == 200
    assert fetched.json()["data"]["document"]["nodes"][0]["sub"]["ports"] == ports


def test_ai_rule_endpoint_reports_unavailable_and_returns_generated_payload(
    owner: TestClient, monkeypatch: Any
) -> None:
    from app.workshop import ai_rule

    session = _session(owner)
    prompt = "演示一个二次函数扫描"

    def unavailable(*_args: Any, **_kwargs: Any) -> dict[str, Any]:
        raise ai_rule.AiRuleUnavailable("未配置主力模型 LLM_API_KEY，可展开代码抽屉手动编写规则")

    monkeypatch.setattr(ai_rule, "generate_ai_rule", unavailable)
    failed = owner.post("/api/v1/workshop/ai-rule-block", headers=_h(session), json={"prompt": prompt})
    assert failed.status_code == 503
    assert failed.json()["error"]["code"] == "MODEL_UNAVAILABLE"
    assert "LLM_API_KEY" in failed.json()["error"]["message"]

    def generated(*_args: Any, **_kwargs: Any) -> dict[str, Any]:
        return {
            "version": 1, "prompt": prompt, "title": "二次函数扫描", "summary": "测试",
            "controls": [{"key": "a", "label": "A", "value": 1, "min": -3, "max": 3, "step": 0.1}],
            "presets": [{"label": "默认", "params": {"a": 1}}], "preferredView": "chart",
            "code": "function run({ params }) { return { data: {}, frames: [{ title: '1', summary: '1' }, { title: '2', summary: '2' }] }; }",
            "verificationNote": "a=1 时 f(1)=1",
        }

    monkeypatch.setattr(ai_rule, "generate_ai_rule", generated)
    created = owner.post("/api/v1/workshop/ai-rule-block", headers=_h(session), json={"prompt": prompt})
    assert created.status_code == 200
    assert created.json()["data"]["title"] == "二次函数扫描"
    assert created.json()["data"]["presets"][0]["params"]["a"] == 1


def test_composite_2_0_fields_and_deep_nesting_round_trip(owner: TestClient) -> None:
    """Composite 2.0 透出参数、封面预览、简介及多层嵌套（5层）通过校验并完整保留。"""
    doc = {
        "version": 1, "title": "宏观分层系统", "zoom": 1, "wires": [], "strokes": [],
        "nodes": [{
            "id": "comp_root", "type": "composite", "x": 10, "y": 10, "params": {}, "text": "市场模块",
            "sub": {
                "nodes": [
                    {"id": "s1", "type": "slider", "x": 0, "y": 0, "params": {"v": 0.4}},
                    {"id": "v1", "type": "spark", "x": 160, "y": 0, "params": {}},
                ],
                "wires": [{"id": "w1", "from": "s1", "to": "v1", "toPort": "in"}],
                "ports": [],
                "exposedParams": [
                    {"nodeId": "s1", "paramKey": "v", "label": "价格弹性", "min": 0, "max": 2, "step": 0.05},
                    {"nodeId": "ghost", "paramKey": "v", "label": "应被过滤"},
                ],
                "previewNodeId": "v1",
                "summary": "封装供需核心参数与趋势观察",
            },
        }],
    }
    created = _create(owner, doc=doc)
    sub = created["document"]["nodes"][0]["sub"]
    assert len(sub["exposedParams"]) == 1
    assert sub["exposedParams"][0]["label"] == "价格弹性"
    assert sub["previewNodeId"] == "v1"
    assert sub["summary"] == "封装供需核心参数与趋势观察"


def test_ai_rule_fuse_and_composite_summary_endpoints(owner: TestClient, monkeypatch: Any) -> None:
    from app.workshop import ai_rule

    session = _session(owner)
    monkeypatch.setattr(ai_rule, "fuse_ai_rule", lambda *args, **kwargs: {
        "version": 1, "prompt": "融合三曲线", "title": "运动能量综合仪", "summary": "同屏展示位移、速度、能量",
        "controls": [{"key": "k", "label": "刚度", "value": 2, "min": 0.5, "max": 10, "step": 0.5}],
        "presets": [{"label": "弱刚度", "params": {"k": 1}}, {"label": "强刚度", "params": {"k": 8}}],
        "inputs": [{"id": "in_1", "label": "初速度", "kind": "scalar"}],
        "outputs": [{"id": "energy", "label": "总能量", "kind": "scalar"}],
        "preferredView": "chart",
        "code": "function run({ params, inputs }) { return { data: { value: params.k, outputs: { energy: params.k } }, frames: [{ title: '1', summary: '1' }] }; }",
        "verificationNote": "k=2 时 energy=2",
    })
    fused = owner.post(
        "/api/v1/workshop/ai-rule-fuse",
        headers=_h(session),
        json={
            "user_prompt": "将位移、速度、能量融合成一块同屏三曲线综合积木",
            "nodes_summary": [{"id": "n1", "type": "springOsc"}, {"id": "n2", "type": "energyMeter"}],
            "wires_summary": [{"from": "n1", "to": "n2"}],
            "external_ports": {"inputs": [{"id": "in_1", "label": "初速度", "kind": "scalar"}], "outputs": []},
        },
    )
    assert fused.status_code == 200, fused.text
    assert fused.json()["data"]["title"] == "运动能量综合仪"
    assert fused.json()["data"]["outputs"][0]["id"] == "energy"

    monkeypatch.setattr(ai_rule, "summarize_composite", lambda *args, **kwargs: {
        "title": "二阶阻尼分析组", "summary": "调节阻尼比并输出时域衰减曲线",
    })
    named = owner.post(
        "/api/v1/workshop/summarize-composite",
        headers=_h(session),
        json={"nodes_summary": [{"id": "n1", "type": "slider", "title": "阻尼比"}], "wires_summary": [], "ports_summary": []},
    )
    assert named.status_code == 200, named.text
    assert named.json()["data"]["title"] == "二阶阻尼分析组"


def test_blueprints_crud_and_session_isolation(owner: TestClient, guest: TestClient) -> None:
    session = _session(owner)
    # 1) 保存 composite 蓝图
    comp_resp = owner.post(
        "/api/v1/workshop/blueprints",
        headers=_h(session),
        json={
            "kind": "composite",
            "title": "经典 PID 控制器",
            "summary": "比例积分微分控制模块",
            "blueprint": {
                "sub": {
                    "nodes": [
                        {"id": "pi1", "type": "portIn", "x": 0, "y": 0, "params": {}},
                        {"id": "r1", "type": "delayRegister", "x": 120, "y": 0, "params": {"init": 0}},
                        {"id": "po1", "type": "portOut", "x": 260, "y": 0, "params": {}},
                    ],
                    "wires": [
                        {"id": "w1", "from": "pi1", "to": "r1", "toPort": "next"},
                        {"id": "w2", "from": "r1", "to": "po1", "toPort": "in"},
                    ],
                    "ports": [
                        {"id": "pi1", "dir": "in", "label": "误差 e", "kind": "scalar"},
                        {"id": "po1", "dir": "out", "label": "控制量 u", "kind": "scalar"},
                    ],
                    "exposedParams": [{"nodeId": "r1", "paramKey": "init", "label": "初值", "min": -10, "max": 10, "step": 0.5}],
                    "summary": "比例积分微分控制模块",
                },
            },
        },
    )
    assert comp_resp.status_code == 201, comp_resp.text
    bp_id = comp_resp.json()["data"]["id"]
    assert comp_resp.json()["data"]["blueprint"]["sub"]["exposedParams"][0]["label"] == "初值"

    # 2) 保存 aiRule 蓝图
    ai_resp = owner.post(
        "/api/v1/workshop/blueprints",
        headers=_h(session),
        json={
            "kind": "aiRule",
            "title": "M/M/1 排队引擎",
            "summary": "计算平均队长",
            "blueprint": {
                "payload": json.dumps({
                    "version": 1, "prompt": "排队", "title": "M/M/1", "summary": "排队",
                    "controls": [{"key": "lam", "label": "到达率", "value": 2, "min": 1, "max": 9, "step": 1}],
                    "preferredView": "chart",
                    "code": "function run({ params }) { return { data: { value: params.lam }, frames: [{ title: '1', summary: '1' }] }; }",
                }),
                "params": {"lam": 2},
            },
        },
    )
    assert ai_resp.status_code == 201, ai_resp.text

    # 3) 列表可见 2 个蓝图，且 guest 会话不可见/不可删
    items = owner.get("/api/v1/workshop/blueprints").json()["data"]["items"]
    assert len(items) >= 2
    assert any(item["id"] == bp_id for item in items)

    gsession = _session(guest)
    assert guest.get("/api/v1/workshop/blueprints").json()["data"]["items"] == []
    assert guest.delete(f"/api/v1/workshop/blueprints/{bp_id}", headers=_h(gsession)).status_code == 404

    # 4) owner 删除成功
    assert owner.delete(f"/api/v1/workshop/blueprints/{bp_id}", headers=_h(session)).status_code == 204
    assert not any(item["id"] == bp_id for item in owner.get("/api/v1/workshop/blueprints").json()["data"]["items"])


def test_node_dimensions_and_large_ai_rule_payload_validation(owner: TestClient) -> None:
    session = _session(owner)
    large_code = "function run({ params }) {\n" + ("  const step = 1;\n" * 2400) + "  return { data: {}, frames: [{ title: '1', summary: 'ok' }] };\n}"
    payload_str = json.dumps({
        "version": 1,
        "prompt": "大型合法规则载荷测试",
        "title": "大型规则",
        "summary": "约 42KB 合法 JSON 不应被静默截断",
        "controls": [],
        "preferredView": "chart",
        "code": large_code,
    }, ensure_ascii=False)
    assert 35_000 < len(payload_str) < 65_536

    doc = {
        "version": 1,
        "title": "尺寸与大载荷保留",
        "zoom": 1,
        "wires": [],
        "strokes": [],
        "nodes": [
            {"id": "sized", "type": "textNote", "x": 20, "y": 30, "w": 420.5, "h": 180.25, "params": {}, "text": "自定义宽高"},
            {"id": "unsized", "type": "slider", "x": 60, "y": 80, "params": {"v": 1}},
            {"id": "big_ai", "type": "aiRuleBlock", "x": 120, "y": 140, "params": {}, "payload": payload_str},
        ],
    }
    created = _create(owner, session, doc)["document"]["nodes"]
    assert created[0]["w"] == 420.5 and created[0]["h"] == 180.25
    assert "w" not in created[1] and "h" not in created[1]
    assert json.loads(created[2]["payload"])["title"] == "大型规则"

    # 非法尺寸与损坏/超限 aiRuleBlock 载荷均应显式 422 拒绝
    bad_dim = dict(DOC, nodes=[{"id": "n1", "type": "textNote", "x": 0, "y": 0, "w": 40, "params": {}}], wires=[])
    assert owner.post("/api/v1/works", headers=_h(session), json={"document": bad_dim}).status_code == 422

    broken_ai = dict(DOC, nodes=[{"id": "n1", "type": "aiRuleBlock", "x": 0, "y": 0, "params": {}, "payload": "{broken"}], wires=[])
    assert owner.post("/api/v1/works", headers=_h(session), json={"document": broken_ai}).status_code == 422

    oversized_ai = dict(DOC, nodes=[{"id": "n1", "type": "aiRuleBlock", "x": 0, "y": 0, "params": {}, "payload": json.dumps({"x": "a" * 70_000})}], wires=[])
    assert owner.post("/api/v1/works", headers=_h(session), json={"document": oversized_ai}).status_code == 422


def test_account_switch_isolates_workspace_and_restores_across_devices(app: Any) -> None:
    from app.accounts import register_account
    from app.db.session import session_scope

    with session_scope() as db:
        register_account(db, username="iso_alice", email="iso_alice@example.com", password="Password2026!")
        register_account(db, username="iso_bob", email="iso_bob@example.com", password="Password2026!")

    with TestClient(app) as shared_browser:
        # Alice 登录并在自己的工作空间创建作品与蓝图
        login_a = shared_browser.post("/api/v1/auth/login", json={"identifier": "iso_alice", "password": "Password2026!"})
        assert login_a.status_code == 200
        auth_csrf_a = login_a.json()["data"]["csrf_token"]
        ws_a = shared_browser.get("/api/v1/sessions/current").json()["data"]
        alice_work = _create(shared_browser, ws_a, dict(DOC, title="Alice 的私密作品"))["work_id"]
        bp_resp = shared_browser.post("/api/v1/workshop/blueprints", headers=_h(ws_a), json={
            "kind": "aiRule",
            "title": "Alice 的蓝图",
            "summary": "",
            "blueprint": {
                "payload": json.dumps({"version": 1, "code": "function run(){ return { data: {}, frames: [] }; }"}),
                "params": {},
            },
        })
        assert bp_resp.status_code == 201
        alice_bp = bp_resp.json()["data"]["id"]

        # Alice 退出登录：工作空间 Cookie 一并清除
        logout_a = shared_browser.post("/api/v1/auth/logout", headers={"X-CSRF-Token": auth_csrf_a})
        assert logout_a.status_code == 204

        # 同一浏览器切换到 Bob 登录：绝不能看到或越权操作 Alice 的作品/蓝图
        login_b = shared_browser.post("/api/v1/auth/login", json={"identifier": "iso_bob", "password": "Password2026!"})
        assert login_b.status_code == 200
        ws_b = shared_browser.get("/api/v1/sessions/current").json()["data"]
        assert ws_b["session_id"] != ws_a["session_id"]
        assert shared_browser.get("/api/v1/works").json()["data"]["works"] == []
        assert shared_browser.get("/api/v1/workshop/blueprints").json()["data"]["items"] == []
        assert shared_browser.get(f"/api/v1/works/{alice_work}").status_code == 404
        assert _patch(shared_browser, ws_b, alice_work, 1, dict(DOC, title="越权覆盖")).status_code == 404
        assert shared_browser.delete(f"/api/v1/works/{alice_work}", headers=_h(ws_b)).status_code == 404
        assert shared_browser.delete(f"/api/v1/workshop/blueprints/{alice_bp}", headers=_h(ws_b)).status_code == 404

    # Alice 在另一台新设备登录：可完整找回自己的作品与蓝图
    with TestClient(app) as second_device:
        relogin_a = second_device.post("/api/v1/auth/login", json={"identifier": "iso_alice", "password": "Password2026!"})
        assert relogin_a.status_code == 200
        works_a = second_device.get("/api/v1/works").json()["data"]["works"]
        assert any(w["work_id"] == alice_work for w in works_a)
        bps_a = second_device.get("/api/v1/workshop/blueprints").json()["data"]["items"]
        assert any(b["id"] == alice_bp for b in bps_a)


def test_materials_list_supports_offset_and_totals(owner: TestClient) -> None:
    session = _session(owner)
    for idx in range(3):
        resp = owner.post(
            "/api/v1/materials/blank",
            headers=_h(session),
            json={"title": f"分页测试课件 {idx}", "template_id": "lecture"},
        )
        assert resp.status_code == 201, resp.text
    page1 = owner.get("/api/v1/materials?limit=2&offset=0").json()["data"]
    assert len(page1["items"]) == 2
    assert page1["total"] >= 3
    assert page1["total_slides"] >= 12
    assert page1["has_more"] is True

    page2 = owner.get("/api/v1/materials?limit=2&offset=2").json()["data"]
    assert len(page2["items"]) >= 1
    assert {m["material_id"] for m in page1["items"]}.isdisjoint({m["material_id"] for m in page2["items"]})
