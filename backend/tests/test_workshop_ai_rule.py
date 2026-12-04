"""AI 规则方块：结构化清洗与未配置模型的明确状态。"""

import json
from types import SimpleNamespace
from unittest.mock import patch

import pytest

from app.workshop import ai_rule


VALID_CODE = (
    "function run({ params }) {"
    " const frames = [];"
    " for (let i = 0; i < params.n; i += 1) frames.push({ title: String(i), summary: '帧' });"
    " return { data: {}, frames: frames };"
    "}"
)


def test_normalize_rule_payload_keeps_contract_and_filters_unknown_preset_params():
    result = ai_rule.normalize_rule_payload({
        "prompt": "演示一个计数过程",
        "title": "计数",
        "summary": "逐帧计数",
        "controls": [
            {"key": "n", "label": "次数", "value": 3, "min": 1, "max": 9, "step": 1},
            {"key": "bad key", "label": "坏", "value": 1},
        ],
        "presets": [
            {"name": "小规模", "params": {"n": 2}, "text": "1 2"},
            {"title": "未知参数", "params": {"unknown": 1}},
            {"label": "无参数", "params": {"n": 3}},
        ],
        "preferredView": "timeline",
        "code": VALID_CODE,
        "verificationNote": "n=2 时两帧",
    })
    assert result["version"] == 1
    assert result["preferredView"] == "timeline"
    assert result["controls"] == [
        {"key": "n", "label": "次数", "value": 3.0, "min": 1.0, "max": 9.0, "step": 1.0}
    ]
    assert result["presets"] == [
        {"label": "小规模", "params": {"n": 2.0}, "text": "1 2"},
        {"label": "无参数", "params": {"n": 3.0}},
    ]
    assert result["verificationNote"] == "n=2 时两帧"


def test_normalize_rule_payload_rejects_missing_run_and_forbidden_apis():
    with pytest.raises(ValueError, match="function run"):
        ai_rule.normalize_rule_payload({"code": "return 1", "controls": []})
    with pytest.raises(ValueError, match="被禁止"):
        ai_rule.normalize_rule_payload({
            "code": "function run(){ fetch('/api') }",
            "controls": [],
        })
    with pytest.raises(ValueError, match="被禁止"):
        ai_rule.normalize_rule_payload({
            "code": "async function run(){ return {} }",
            "controls": [],
        })


def test_generate_ai_rule_without_model_returns_readable_unavailable_error():
    stub = SimpleNamespace(llm_api_key="", llm_model="", llm_provider="none", llm_base_url="")
    with patch.object(ai_rule, "get_settings", return_value=stub):
        with pytest.raises(ai_rule.AiRuleUnavailable, match="LLM_API_KEY"):
            ai_rule.generate_ai_rule("生成一个实验")


@pytest.mark.parametrize("view", ["shapes", "grid"])
def test_normalize_rule_payload_supports_new_visual_views(view):
    result = ai_rule.normalize_rule_payload({"code": VALID_CODE, "preferredView": view})
    assert result["preferredView"] == view

def test_generate_ai_rule_reports_the_failed_validation(monkeypatch):
    settings = SimpleNamespace(
        llm_api_key="test", llm_model="test", llm_provider="test",
        llm_base_url="https://example.invalid/v1", llm_timeout_s=10,
    )
    monkeypatch.setattr(ai_rule, "get_settings", lambda: settings)
    monkeypatch.setattr(ai_rule.HttpxTransport, "post", lambda *args, **kwargs: (
        200, {"choices": [{"message": {"content": '{"code":"invalid"}'}}]},
    ))

    with pytest.raises(ai_rule.AiRuleUnavailable, match="code 必须包含 function run"):
        ai_rule.generate_ai_rule("生成一个实验")


def test_normalize_rule_payload_supports_custom_inputs_and_outputs():
    result = ai_rule.normalize_rule_payload({
        "code": VALID_CODE,
        "inputs": [
            {"id": "supply", "label": "供给量", "kind": "scalar"},
            {"id": "demand", "label": "需求量", "kind": "scalar"},
            {"id": "bad id", "label": "非法", "kind": "scalar"},
            {"id": "supply", "label": "重复", "kind": "scalar"},
        ],
        "outputs": [
            {"id": "price", "label": "均衡价", "kind": "scalar"},
            {"id": "curve", "label": "曲线", "kind": "series"},
            {"id": "wrong", "label": "非法输出类型", "kind": "matrix2"},
        ],
    })
    assert result["inputs"] == [
        {"id": "supply", "label": "供给量", "kind": "scalar"},
        {"id": "demand", "label": "需求量", "kind": "scalar"},
    ]
    assert result["outputs"] == [
        {"id": "price", "label": "均衡价", "kind": "scalar"},
        {"id": "curve", "label": "曲线", "kind": "series"},
    ]


def test_fuse_ai_rule_and_summarize_composite_handle_unavailable_and_success(monkeypatch):
    stub_off = SimpleNamespace(llm_api_key="", llm_model="", llm_provider="none", llm_base_url="")
    with patch.object(ai_rule, "get_settings", return_value=stub_off):
        with pytest.raises(ai_rule.AiRuleUnavailable, match="LLM_API_KEY"):
            ai_rule.fuse_ai_rule([{"id": "a"}, {"id": "b"}], [], {}, "合并为综合图")
        with pytest.raises(ai_rule.AiRuleUnavailable, match="LLM_API_KEY"):
            ai_rule.summarize_composite([{"id": "a", "type": "slider", "title": "滑杆"}], [], [])

    settings = SimpleNamespace(
        llm_api_key="test", llm_model="test", llm_provider="test",
        llm_base_url="https://example.invalid/v1", llm_timeout_s=15,
    )
    monkeypatch.setattr(ai_rule, "get_settings", lambda: settings)
    monkeypatch.setattr(ai_rule.HttpxTransport, "post", lambda *args, **kwargs: (
        200,
        {"choices": [{"message": {"content": '{"title":"供需均衡组","summary":"根据弹性与税率计算均衡价格"}'}}]},
    ))
    summary = ai_rule.summarize_composite(
        [{"id": "n1", "type": "slider", "title": "弹性"}],
        [],
        [{"id": "po1", "dir": "out", "label": "价格"}],
    )
    assert summary == {"title": "供需均衡组", "summary": "根据弹性与税率计算均衡价格"}



def test_normalize_compose_plan_filters_invalid_types_and_wires() -> None:
    plan = ai_rule.normalize_compose_plan(
        {
            "title": "弹簧能量实验",
            "summary": "弹簧振子连接轨迹仪与能量表",
            "add_nodes": [
                {"ref": "osc", "type": "springOsc", "params": {"k": 4, "bad": float("nan")}},
                {"ref": "meter", "type": "energyMeter"},
                {"ref": "evil", "type": "notInCatalog"},
            ],
            "wires": [
                {"from": "osc", "fromPort": "out", "to": "meter", "toPort": "in"},
                {"from": "osc", "fromPort": "out", "to": "osc", "toPort": "in"},
                {"from": "exist_1", "fromPort": "out", "to": "meter", "toPort": "in"},
                {"from": "evil", "fromPort": "out", "to": "meter", "toPort": "in"},
            ],
        },
        allowed_types={"springOsc", "energyMeter"},
        existing_ids={"exist_1"},
    )
    assert len(plan["add_nodes"]) == 2
    assert plan["add_nodes"][0]["params"] == {"k": 4.0}
    # 同一输入口 (meter, in) 去重只保留首条有效连线，自环与无效 ref 均被过滤
    assert plan["wires"] == [{"from": "osc", "fromPort": "out", "to": "meter", "toPort": "in"}]


def test_compose_forge_contract_and_limits():
    spec = {"title": "转换", "prompt": "计算数值", "preferredView": "auto",
            "inputs": [{"id": "m", "label": "矩阵", "kind": "matrix2"}],
            "outputs": [{"id": "result", "label": "读数", "kind": "scalar"}]}
    raw = {"add_nodes": [{"ref": "mine", "type": "custom:test"}] + [
        {"ref": f"bridge{i}", "type": "aiRuleBlock", "rule_spec": spec} for i in range(3)
    ], "wires": [{"from": "mine", "to": "bridge0", "toPort": "missing"},
                 {"from": "mine", "to": "bridge0", "toPort": "m"}]}
    plan = ai_rule.normalize_compose_plan(raw, allowed_types={"custom:test"}, existing_ids=set())
    assert [node["ref"] for node in plan["add_nodes"]] == ["mine", "bridge0", "bridge1", "bridge2"]
    assert plan["add_nodes"][1]["rule_spec"]["inputs"] == spec["inputs"]
    assert [wire["toPort"] for wire in plan["wires"]] == ["m"]
    standalone = {"add_nodes": [{"type": "aiRuleBlock", "rule_spec": {**spec, "outputs": []}}]}
    fallback = ai_rule.normalize_compose_plan(standalone, allowed_types=set(), existing_ids=set())
    assert fallback["add_nodes"][0]["rule_spec"]["outputs"] == [
        {"id": "out", "label": "核心数值", "kind": "scalar"},
    ]
    standalone["add_nodes"][0]["rule_spec"]["preferredView"] = "invalid"
    with pytest.raises(ValueError):
        ai_rule.normalize_compose_plan(standalone, allowed_types=set(), existing_ids=set())
    builtins_only = ai_rule.normalize_compose_plan(raw, allowed_types={"custom:test"}, existing_ids=set(), allow_forge=False)
    assert [node["ref"] for node in builtins_only["add_nodes"]] == ["mine"]


def test_generate_rule_passes_clean_port_contract(monkeypatch):
    monkeypatch.setattr(ai_rule, "_invoke_rule_llm", lambda **kwargs: kwargs["context"])
    outputs = [{"id": "reading", "label": "读数", "kind": "scalar"}]
    context = ai_rule.generate_ai_rule("生成读数积木", port_contract={"inputs": [], "outputs": outputs})
    assert context["port_contract"] == {"inputs": [], "outputs": outputs}


@pytest.mark.parametrize("prompt", ["生成人船模型", "帮我搭一个人船模型。", "人船系统实验"])
def test_person_boat_compose_routes_to_the_conservation_model(monkeypatch, prompt):
    def unexpected_model_call():
        pytest.fail("The standard person–boat model should use the verified experiment")

    monkeypatch.setattr(ai_rule, "get_settings", unexpected_model_call)
    plan = ai_rule.compose_workshop_canvas(
        prompt, mode="compose", existing_nodes=[{"id": "personBoat"}], existing_wires=[],
        catalog=[{"type": "projectile"}, {"type": "universalStageView"}],
    )
    model, stage = plan["add_nodes"]
    assert model["type"] == "aiRuleBlock"
    assert model["ref"] != "personBoat"
    assert stage["type"] == "universalStageView"
    assert plan["wires"] == [{"from": model["ref"], "fromPort": "out", "to": stage["ref"], "toPort": "in"}]
    spec = model["rule_spec"]
    forge_prompt = f'{spec["title"]}：{spec["prompt"]}。 {spec["summary"]}'
    payload = ai_rule.generate_ai_rule(forge_prompt, port_contract=spec)
    assert payload["title"] == "人船模型"
    assert payload["outputs"] == spec["outputs"]
    assert [control["key"] for control in payload["controls"]] == ["personMass", "boatMass", "distance"]


@pytest.mark.parametrize("matched_type", [None, "springOsc"])
def test_compose_requires_the_requested_core_even_when_other_experiments_are_compatible(monkeypatch, matched_type):
    settings = SimpleNamespace(llm_api_key="test", llm_model="test", llm_provider="test",
                               llm_base_url="https://example.invalid/v1", llm_timeout_s=15)
    monkeypatch.setattr(ai_rule, "get_settings", lambda: settings)
    prompt = "搭一个弹簧振子，保留机械能随时间的读数"
    model = {"name": "弹簧振子", "requirement": "胡克定律与机械能", "catalog_type": matched_type}
    stage = {"ref": "stage", "type": "universalStageView"}
    wrong_plan = {"model_refs": ["core"], "add_nodes": [{"ref": "core", "type": "projectile"}, stage]}
    core = {"ref": "core", "type": matched_type or "aiRuleBlock"}
    if not matched_type:
        core["rule_spec"] = {"title": "弹簧振子", "prompt": "按胡克定律计算", "preferredView": "chart", "outputs": [
            {"id": "position", "label": "位移", "kind": "series"},
            {"id": "energy", "label": "能量", "kind": "series"},
        ]}
    right_plan = {"model_refs": [matched_type or "core"], "add_nodes": [core, stage],
                  "wires": [{"from": "core", "fromPort": "out" if matched_type else "position", "to": "stage"}]}
    calls = []

    def fake_complete(**kwargs):
        context = json.loads(kwargs["messages"][1]["content"])
        calls.append(context)
        if len(calls) == 1:
            kwargs["validator"]({"models": [model]})
        else:
            assert "projectile" not in {item["type"] for item in context["catalog"]}
            assert context["forge_limit"] == (0 if matched_type else 1)
            with pytest.raises(ValueError, match="弹簧振子"):
                kwargs["validator"](wrong_plan)
            if not matched_type:
                redundant_chart = {**core, "ref": "chart"}
                with pytest.raises(ValueError, match="由核心规则输出图表帧"):
                    kwargs["validator"]({**right_plan, "add_nodes": [core, stage, redundant_chart]})
            kwargs["validator"](right_plan)

    monkeypatch.setattr(ai_rule, "complete_json", fake_complete)
    catalog = [{"type": "projectile"}, {"type": "universalStageView"}]
    if matched_type:
        catalog.append({"type": matched_type})
    plan = ai_rule.compose_workshop_canvas(prompt, mode="compose", catalog=catalog,
                                         existing_nodes=[], existing_wires=[])
    assert len(calls) == 2
    assert plan["add_nodes"][0]["type"] == core["type"]
    if not matched_type:
        spec = plan["add_nodes"][0]["rule_spec"]
        assert prompt in spec["prompt"]
        assert "位移、能量" in spec["prompt"]
        assert spec["outputs"] == [{"id": "out", "kind": "customFrames", "label": "多曲线实验帧"}]
        assert plan["wires"][0]["fromPort"] == "out"


def test_compose_stage1_preserves_custom_block_ports_and_full_summary(monkeypatch):
    settings = SimpleNamespace(llm_api_key="test", llm_model="test", llm_provider="test",
                               llm_base_url="https://example.invalid/v1", llm_timeout_s=15)
    monkeypatch.setattr(ai_rule, "get_settings", lambda: settings)
    long_summary = "强碱滴定弱酸模型：输入酸浓度 Ca 与电离常数 Ka，计算完整 pH 滴定曲线并标出等当点突跃区间。" * 3
    calls = []

    def fake_complete(**kwargs):
        context = json.loads(kwargs["messages"][1]["content"])
        calls.append(context)
        if len(calls) == 1:
            kwargs["validator"]({
                "models": [{
                    "name": "强碱滴定弱酸模型",
                    "requirement": "输入酸浓度与 Ka，输出 pH 序列",
                    "catalog_type": "custom:titration_1",
                }],
                "support_types": ["slider", "universalStageView"],
            })
        else:
            kwargs["validator"]({
                "title": "复用滴定模型",
                "summary": "复用个人积木完成滴定实验",
                "model_refs": ["m1"],
                "add_nodes": [
                    {"ref": "s1", "type": "slider"},
                    {"ref": "m1", "type": "custom:titration_1"},
                    {"ref": "v1", "type": "universalStageView"},
                ],
                "wires": [
                    {"from": "s1", "fromPort": "out", "to": "m1", "toPort": "Ca"},
                    {"from": "m1", "fromPort": "pH_series", "to": "v1", "toPort": "in"},
                ],
            })

    monkeypatch.setattr(ai_rule, "complete_json", fake_complete)
    catalog = [
        {
            "type": "slider",
            "title": "滑杆",
            "badge": "输入",
            "source": "builtin",
            "summary": "输出标量",
            "inputs": [],
            "outputs": [{"id": "out", "label": "值", "kind": "scalar"}],
        },
        {
            "type": "universalStageView",
            "title": "通用舞台",
            "badge": "视图",
            "source": "builtin",
            "inputs": [{"id": "in", "label": "输入"}],
            "outputs": [],
        },
        {
            "type": "custom:titration_1",
            "title": "强碱滴定弱酸 pH 模型",
            "badge": "自建规则",
            "source": "custom",
            "summary": long_summary,
            "inputs": [
                {"id": "Ca", "label": "酸浓度", "kind": "scalar"},
                {"id": "Ka", "label": "电离常数", "kind": "scalar"},
            ],
            "outputs": [
                {"id": "pH_series", "label": "pH 序列", "kind": "series"},
            ],
        },
    ]
    plan = ai_rule.compose_workshop_canvas(
        "搭一个强碱滴定弱酸的 pH 曲线实验",
        mode="compose",
        catalog=catalog,
        existing_nodes=[],
        existing_wires=[],
    )
    stage1_catalog = {item["type"]: item for item in calls[0]["catalog"]}
    assert stage1_catalog["slider"]["purpose"] == "输出标量"
    assert stage1_catalog["slider"]["outputs"] == [{"id": "out", "kind": "scalar"}]
    assert "inputs" not in stage1_catalog["slider"]
    custom_entry = stage1_catalog["custom:titration_1"]
    assert custom_entry["source"] == "custom"
    assert custom_entry["purpose"] == long_summary[:300]
    assert custom_entry["inputs"] == [
        {"id": "Ca", "label": "酸浓度", "kind": "scalar"},
        {"id": "Ka", "label": "电离常数", "kind": "scalar"},
    ]
    assert custom_entry["outputs"] == [{"id": "pH_series", "label": "pH 序列", "kind": "series"}]
    assert any(node["type"] == "custom:titration_1" for node in plan["add_nodes"])



def test_system_prompt_declares_teaching_palette_and_view_few_shots():
    for color in ("#2B5B84", "#D96B43", "#2E8B57", "#C0392B", "#0F172A", "#6B7280"):
        assert color in ai_rule.SYSTEM_PROMPT
    for keyword in ("440,240", "20px 安全边距", "右上角简洁数值 HUD", "禁止只返回一个纯 table"):
        assert keyword in ai_rule.SYSTEM_PROMPT
    view, sample = ai_rule.pick_view_few_shot("演示二维热扩散与网格演化")
    assert view == "grid"
    assert sample["preferredView"] == "grid"
    assert "presets" in sample and len(sample["presets"]) >= 2
    view, sample = ai_rule.pick_view_few_shot("任意描述", "timeline")
    assert view == "timeline"
    assert sample["preferredView"] == "timeline"


def test_generate_rule_injects_single_few_shot_and_retry_escalation(monkeypatch):
    captured: dict = {}

    def fake_invoke(**kwargs):
        captured["system"] = kwargs["system_prompt"]
        captured["context"] = kwargs["context"]
        return {"ok": True}

    monkeypatch.setattr(ai_rule, "_invoke_rule_llm", fake_invoke)
    contract = {"preferredView": "shapes", "inputs": [], "outputs": []}
    ai_rule.generate_ai_rule("搭一个弹簧振子", port_contract=contract)
    assert captured["context"]["few_shot_view"] == "shapes"
    assert captured["context"]["few_shot"]["preferredView"] == "shapes"
    assert "第 2 次尝试" not in captured["system"]
    assert "第 3 次尝试" not in captured["system"]

    ai_rule.generate_ai_rule("搭一个弹簧振子", last_error="参数 amplitude 未被使用", port_contract=contract, retry_attempt=1)
    assert "第 2 次尝试" in captured["system"]
    assert "第 3 次尝试" not in captured["system"]

    ai_rule.generate_ai_rule("搭一个弹簧振子", last_error="仍然失败", port_contract=contract, retry_attempt=2)
    assert "第 3 次尝试" in captured["system"]
    assert "降级" in captured["system"]


def test_normalize_rule_payload_keeps_optional_assertions():
    result = ai_rule.normalize_rule_payload({
        "code": VALID_CODE,
        "assertions": [
            {"desc": "平衡时输出为零", "params": {"n": 2}, "expr": "data.value === 0", "expect": 0},
            {"desc": "   "},
            {"desc": "带非法参数", "params": {"bad key": 1, "n": float("nan")}},
        ],
    })
    assert result["assertions"] == [
        {"desc": "平衡时输出为零", "params": {"n": 2.0}, "expr": "data.value === 0", "expect": 0.0},
        {"desc": "带非法参数"},
    ]


def test_compose_topology_rejects_orphan_slider_and_empty_view():
    port_map = {
        "slider": {"badge": "源", "inputs": [], "outputs": [{"id": "out", "kind": "scalar"}]},
        "energyMeter": {"badge": "视图", "inputs": [{"id": "in", "kind": "body"}], "outputs": []},
        "universalStageView": {"badge": "视图", "inputs": [{"id": "in", "kind": ""}], "outputs": []},
    }

    def check(plan):
        ai_rule._check_compose_topology(plan, port_map, [], "compose")

    with pytest.raises(ValueError, match="没有任何出线"):
        check({"add_nodes": [{"ref": "s", "type": "slider"}], "wires": []})
    with pytest.raises(ValueError, match="没有可接标量的输入口|没有任何出线"):
        check({
            "add_nodes": [{"ref": "s", "type": "slider"}, {"ref": "m", "type": "energyMeter"}],
            "wires": [{"from": "s", "fromPort": "out", "to": "m", "toPort": "in"}],
        })
    with pytest.raises(ValueError, match="没有接入任何数据"):
        check({"add_nodes": [{"ref": "v", "type": "universalStageView"}], "wires": []})
    check({
        "add_nodes": [{"ref": "s", "type": "slider"}, {"ref": "v", "type": "universalStageView"}],
        "wires": [{"from": "s", "fromPort": "out", "to": "v", "toPort": "in"}],
    })


def test_compose_previous_plan_enables_incremental_edits(monkeypatch):
    settings = SimpleNamespace(llm_api_key="test", llm_model="test", llm_provider="test",
                               llm_base_url="https://example.invalid/v1", llm_timeout_s=15)
    monkeypatch.setattr(ai_rule, "get_settings", lambda: settings)
    calls = []

    def fake_complete(**kwargs):
        context = json.loads(kwargs["messages"][1]["content"])
        calls.append(context)
        if len(calls) == 1:
            kwargs["validator"]({
                "models": [{"name": "弹簧振子", "requirement": "胡克定律与机械能", "catalog_type": "springOsc"}],
                "support_types": ["slider", "universalStageView"],
            })
        else:
            assert context["previous_plan"]["title"] == "旧方案"
            assert context["previous_plan"]["add_nodes"][0]["ref"] == "old"
            assert "springOsc" in {item["type"] for item in context["catalog"]}
            kwargs["validator"]({
                "model_refs": ["old"],
                "add_nodes": [
                    {"ref": "old", "type": "springOsc"},
                    {"ref": "view", "type": "universalStageView"},
                ],
                "wires": [{"from": "old", "fromPort": "out", "to": "view", "toPort": "in"}],
            })

    monkeypatch.setattr(ai_rule, "complete_json", fake_complete)
    catalog = [
        {"type": "springOsc", "badge": "源"},
        {"type": "universalStageView", "badge": "视图"},
    ]
    plan = ai_rule.compose_workshop_canvas(
        "在现有实验上再接一个视图",
        mode="compose",
        catalog=catalog,
        existing_nodes=[],
        existing_wires=[],
        previous_plan={"title": "旧方案", "summary": "", "add_nodes": [{"ref": "old", "type": "springOsc"}], "wires": []},
    )
    assert len(calls) == 2
    assert [node["ref"] for node in plan["add_nodes"]] == ["old", "view"]
    assert plan["wires"] == [{"from": "old", "fromPort": "out", "to": "view", "toPort": "in"}]


def test_compose_previous_plan_keeps_forged_refs_eligible(monkeypatch):
    settings = SimpleNamespace(llm_api_key="test", llm_model="test", llm_provider="test",
                               llm_base_url="https://example.invalid/v1", llm_timeout_s=15)
    monkeypatch.setattr(ai_rule, "get_settings", lambda: settings)
    calls = []
    prior_spec = {"title": "滴定模型", "prompt": "计算 pH", "preferredView": "chart",
                  "inputs": [{"id": "Ca", "label": "酸浓度", "kind": "scalar"}],
                  "outputs": [{"id": "pH", "label": "pH", "kind": "series"}]}

    def fake_complete(**kwargs):
        context = json.loads(kwargs["messages"][1]["content"])
        calls.append(context)
        if len(calls) == 1:
            kwargs["validator"]({
                "models": [{"name": "滴定模型", "requirement": "pH 曲线", "catalog_type": None}],
                "support_types": ["slider", "universalStageView"],
            })
        else:
            kwargs["validator"]({
                "model_refs": ["model"],
                "add_nodes": [
                    {"ref": "slider", "type": "slider", "params": {"v": 0.1, "min": 0, "max": 1, "step": 0.01}},
                    {"ref": "model", "type": "aiRuleBlock", "rule_spec": prior_spec},
                    {"ref": "view", "type": "universalStageView"},
                ],
                "wires": [
                    {"from": "slider", "fromPort": "out", "to": "model", "toPort": "Ca"},
                    {"from": "model", "fromPort": "pH", "to": "view", "toPort": "in"},
                ],
            })

    monkeypatch.setattr(ai_rule, "complete_json", fake_complete)
    plan = ai_rule.compose_workshop_canvas(
        "在这个滴定实验上再加一个视图",
        mode="compose",
        catalog=[{"type": "slider", "badge": "源"}, {"type": "universalStageView", "badge": "视图"}],
        existing_nodes=[],
        existing_wires=[],
        previous_plan={"title": "旧滴定", "summary": "", "add_nodes": [
            {"ref": "model", "type": "aiRuleBlock", "rule_spec": prior_spec},
        ], "wires": []},
    )
    assert len(calls) == 2
    assert any(node.get("rule_spec") for node in plan["add_nodes"])


def test_compose_additive_increment_merges_previous_plan_when_model_omits_it(monkeypatch):
    assert ai_rule.ADDITIVE_PROMPT_RE.search("再新增一个独立视图")
    settings = SimpleNamespace(llm_api_key="test", llm_model="test", llm_provider="test",
                               llm_base_url="https://example.invalid/v1", llm_timeout_s=15)
    monkeypatch.setattr(ai_rule, "get_settings", lambda: settings)
    calls = []
    omitted = {
        "model_refs": ["view"],
        "add_nodes": [{"ref": "view", "type": "energyMeter"}],
        "wires": [{"from": "old", "fromPort": "out", "to": "view", "toPort": "in"}],
    }

    def fake_complete(**kwargs):
        context = json.loads(kwargs["messages"][1]["content"])
        calls.append(context)
        if len(calls) == 1:
            kwargs["validator"]({
                "models": [{"name": "能量表", "requirement": "显示机械能", "catalog_type": "energyMeter"}],
                "support_types": ["springOsc"],
            })
        else:
            with pytest.raises(ValueError, match="增量修改"):
                kwargs["validator"](omitted)
            kwargs["validator"](omitted)

    monkeypatch.setattr(ai_rule, "complete_json", fake_complete)
    plan = ai_rule.compose_workshop_canvas(
        "在这个实验上再接一个能量表视图",
        mode="compose",
        catalog=[
            {"type": "springOsc", "badge": "源"},
            {"type": "energyMeter", "badge": "视图"},
            {"type": "trailView", "badge": "视图"},
        ],
        existing_nodes=[],
        existing_wires=[],
        previous_plan={
            "title": "旧实验", "summary": "",
            "add_nodes": [
                {"ref": "old", "type": "springOsc"},
                {"ref": "oldView", "type": "trailView"},
            ],
            "wires": [{"from": "old", "fromPort": "out", "to": "oldView", "toPort": "in"}],
        },
    )
    refs = {node["ref"] for node in plan["add_nodes"]}
    assert {"old", "oldView", "view"} <= refs
    assert any(wire["from"] == "old" and wire["to"] == "oldView" for wire in plan["wires"])
    assert any(wire["to"] == "view" for wire in plan["wires"])


def test_compose_topology_repairs_orphan_slider_on_final_attempt():
    port_map = {
        "slider": {"badge": "源", "inputs": [], "outputs": [{"id": "out", "kind": "scalar"}]},
        "springOsc": {"badge": "源", "inputs": [], "outputs": [{"id": "out", "kind": "body"}]},
        "universalStageView": {"badge": "视图", "inputs": [{"id": "in", "kind": ""}], "outputs": []},
    }
    plan = {
        "add_nodes": [
            {"ref": "orphan", "type": "slider"},
            {"ref": "osc", "type": "springOsc"},
            {"ref": "view", "type": "universalStageView"},
        ],
        "wires": [{"from": "osc", "fromPort": "out", "to": "view", "toPort": "in"}],
    }
    ai_rule._check_compose_topology(plan, port_map, [], "compose", repair_orphans=True)
    assert [node["ref"] for node in plan["add_nodes"]] == ["osc", "view"]


def test_compose_topology_drops_extra_unwired_view_on_final_attempt():
    # 模型常多塞一个没接线的“对比舞台”；末次重试应剔除它，而不是让整单编排失败。
    port_map = {
        "slider": {"badge": "源", "inputs": [], "outputs": [{"id": "out", "kind": "scalar"}]},
        "studyOptim": {"badge": "变换", "inputs": [
            {"id": "地形", "kind": "scalar"}, {"id": "起点 x", "kind": "scalar"},
            {"id": "起点 y", "kind": "scalar"}, {"id": "学习率", "kind": "scalar"},
            {"id": "步数", "kind": "scalar"},
        ], "outputs": [{"id": "SGD", "kind": "tensor2d"}]},
        "studyTrajectory": {"badge": "视图", "inputs": [
            {"id": "SGD", "kind": "tensor2d"}, {"id": "Momentum", "kind": "tensor2d"},
        ], "outputs": []},
        "universalStageView": {"badge": "视图", "inputs": [{"id": "in", "kind": ""}], "outputs": []},
    }
    ports = ["地形", "起点 x", "起点 y", "学习率", "步数"]
    plan = {
        "add_nodes": [{"ref": "run", "type": "studyOptim"},
                      *[{"ref": f"s{i}", "type": "slider"} for i in range(len(ports))],
                      {"ref": "view", "type": "studyTrajectory"},
                      {"ref": "extra", "type": "universalStageView"}],
        "wires": [{"from": f"s{i}", "fromPort": "out", "to": "run", "toPort": port}
                  for i, port in enumerate(ports)]
        + [{"from": "run", "fromPort": "SGD", "to": "view", "toPort": "SGD"},
           {"from": "run", "fromPort": "SGD", "to": "view", "toPort": "Momentum"}],
    }
    ai_rule._check_compose_topology(plan, port_map, [], "compose", repair_orphans=True)
    refs = [node["ref"] for node in plan["add_nodes"]]
    assert "extra" not in refs and "view" in refs and "run" in refs
    assert not any(wire["from"] == "extra" or wire["to"] == "extra" for wire in plan["wires"])


def test_compose_incremental_skips_strict_model_binding(monkeypatch):
    settings = SimpleNamespace(llm_api_key="test", llm_model="test", llm_provider="test",
                               llm_base_url="https://example.invalid/v1", llm_timeout_s=15)
    monkeypatch.setattr(ai_rule, "get_settings", lambda: settings)
    calls = []

    def fake_complete(**kwargs):
        context = json.loads(kwargs["messages"][1]["content"])
        calls.append(context)
        if len(calls) == 1:
            kwargs["validator"]({
                "models": [{"name": "指标读数视图", "requirement": "显示阻尼比与机械能数值", "catalog_type": None}],
                "support_types": ["slider", "universalStageView"],
            })
        else:
            kwargs["validator"]({
                "model_refs": [],
                "add_nodes": [
                    {"ref": "slider", "type": "slider", "params": {"v": 0.1, "min": 0, "max": 1, "step": 0.01}},
                    {"ref": "stage", "type": "universalStageView"},
                ],
                "wires": [{"from": "slider", "fromPort": "out", "to": "stage", "toPort": "in"}],
            })

    monkeypatch.setattr(ai_rule, "complete_json", fake_complete)
    plan = ai_rule.compose_workshop_canvas(
        "再新增一个中文指标读数视图",
        mode="compose",
        catalog=[
            {"type": "slider", "badge": "源"},
            {"type": "universalStageView", "badge": "视图", "inputs": [{"id": "in", "label": "输入"}]},
        ],
        existing_nodes=[],
        existing_wires=[],
        previous_plan={"title": "旧方案", "summary": "", "add_nodes": [{"ref": "slider", "type": "slider"}], "wires": []},
    )
    assert {node["ref"] for node in plan["add_nodes"]} == {"slider", "stage"}


def test_compose_topology_reconciles_builtin_ports_and_drops_incompatible_wires():
    port_map = {
        "slider": {"badge": "源", "inputs": [], "outputs": [{"id": "out", "kind": "scalar"}]},
        "springOsc": {"badge": "源", "inputs": [{"id": "t", "kind": "scalar"}], "outputs": [{"id": "out", "kind": "body"}]},
        "universalStageView": {"badge": "视图", "inputs": [{"id": "in", "kind": "scalar|series|customFrames"}], "outputs": []},
        "trailView": {"badge": "视图", "inputs": [{"id": "in", "kind": "body"}], "outputs": []},
    }
    plan = {
        "add_nodes": [
            {"ref": "stage", "type": "universalStageView"},
            {"ref": "s1", "type": "slider"},
            {"ref": "s2", "type": "slider"},
            {"ref": "osc", "type": "springOsc"},
            {"ref": "trail", "type": "trailView"},
        ],
        "wires": [
            {"from": "s1", "fromPort": "out", "to": "osc", "toPort": "amplitude"},
            {"from": "s2", "fromPort": "out", "to": "osc", "toPort": "damping"},
            {"from": "osc", "fromPort": "out", "to": "stage", "toPort": "in"},
            {"from": "osc", "fromPort": "out", "to": "trail", "toPort": "in"},
        ],
    }
    with pytest.raises(ValueError, match="没有接入任何数据|没有任何出线"):
        ai_rule._check_compose_topology(plan, port_map, [], "compose")
    assert {"from": "s1", "fromPort": "out", "to": "osc", "toPort": "t"} in plan["wires"]
    assert {"from": "osc", "fromPort": "out", "to": "trail", "toPort": "in"} in plan["wires"]
    assert not any(wire["to"] == "stage" for wire in plan["wires"])
    assert not any(wire["from"] == "s2" for wire in plan["wires"])


@pytest.mark.parametrize("comparison", [True, False])
def test_compose_panel_contract_and_simple_chart(comparison):
    prompt = "用相同输入对比原始点积与缩放点积" if comparison else "画一个正态分布曲线"
    view = "panels" if comparison else "chart"
    inputs = [{"id": "scale", "label": "缩放", "kind": "scalar"}] if comparison else []
    outputs = [{"id": "view", "label": "实验结果", "kind": "customFrames"}]
    spec = {"prompt": prompt, "title": prompt, "preferredView": view, "inputs": inputs, "outputs": outputs}
    nodes = [{"ref": "core", "type": "aiRuleBlock", "rule_spec": spec},
             {"ref": "stage", "type": "universalStageView"}]
    wires = [{"from": "core", "fromPort": "view", "to": "stage", "toPort": "in"}]
    if comparison:
        nodes.extend([{"ref": "note", "type": "textNote", "text": prompt},
                      {"ref": "scale", "type": "slider", "params": {"v": 1, "min": 0.5, "max": 2, "step": 0.5}}])
        wires.append({"from": "scale", "fromPort": "out", "to": "core", "toPort": "scale"})
    plan = ai_rule.normalize_compose_plan(
        {"add_nodes": nodes, "wires": wires},
        allowed_types={"universalStageView", "textNote", "slider"}, existing_ids=set(),
    )
    contract = plan["add_nodes"][0]["rule_spec"]
    assert contract["preferredView"] == view
    assert contract["inputs"] == inputs
    assert contract["outputs"] == outputs
    assert len(plan["add_nodes"]) == (4 if comparison else 2)
    assert plan["wires"] == wires
    assert ai_rule.normalize_rule_payload({**contract, "code": VALID_CODE})["preferredView"] == view


def test_model_selection_rejects_builtin_without_required_mechanisms(monkeypatch):
    settings = SimpleNamespace(llm_api_key="test", llm_model="test", llm_provider="test",
                               llm_base_url="https://example.invalid/v1", llm_timeout_s=15)
    monkeypatch.setattr(ai_rule, "get_settings", lambda: settings)
    catalog = [
        {"type": "attentionAB", "title": "Attention · 缩放 A/B", "badge": "实验",
         "inputs": [{"id": "in", "label": "dₖ", "kind": "scalar"}],
         "outputs": [{"id": "out", "label": "缩放熵", "kind": "scalar"}]},
        {"type": "universalStageView", "title": "通用舞台", "badge": "视图",
         "inputs": [{"id": "in", "label": "输入"}], "outputs": []},
    ]
    calls = []

    def fake_complete(**kwargs):
        context = json.loads(kwargs["messages"][1]["content"])
        calls.append(context)
        kwargs["validator"]({
            "models": [{
                "name": "缩放注意力对照",
                "requirement": "对比缩放前后权重，并可切换头数和因果掩码",
                "catalog_type": "attentionAB",
            }],
            "support_types": ["slider", "universalStageView"],
        })

    monkeypatch.setattr(ai_rule, "complete_json", fake_complete)
    # 画布已有节点时不走内核短路，确保测到的是“选型按能力拒绝不匹配内置块”这条路径。
    with pytest.raises(ai_rule.AiRuleUnavailable, match="attentionAB.*(机制|不能完整承担)|不能完整承担"):
        ai_rule.compose_workshop_canvas(
            "做一个 Transformer 缩放点积注意力与多头对照实验。对比缩放前后权重，可切换头数和因果掩码。",
            mode="compose", catalog=catalog,
            existing_nodes=[{"id": "old", "type": "attentionAB"}], existing_wires=[],
        )
    selection = {item["type"]: item for item in calls[0]["catalog"]}
    assert "attentionAB" in {key for key in selection}
    assert "dₖ" in selection["attentionAB"]["capability_note"]


def test_model_selection_allows_builtin_without_extra_mechanisms():
    assert ai_rule._capability_gap("attentionAB", "对比缩放前后权重") == (set(), set())
    gap_mechanisms, gap_controls = ai_rule._capability_gap(
        "attentionAB", "对比缩放前后权重并切换头数与因果掩码")
    assert gap_mechanisms == {"head_split", "causal_mask"}
    assert gap_controls == set()


def test_optimizer_requires_all_five_wired_inputs():
    port_map = {
        "studyOptim": {"badge": "变换", "inputs": [
            {"id": "地形", "kind": "scalar"}, {"id": "起点 x", "kind": "scalar"},
            {"id": "起点 y", "kind": "scalar"}, {"id": "学习率", "kind": "scalar"},
            {"id": "步数", "kind": "scalar"},
        ], "outputs": [{"id": "SGD", "kind": "tensor2d"}]},
        "slider": {"badge": "源", "inputs": [], "outputs": [{"id": "out", "kind": "scalar"}]},
        "studyTrajectory": {"badge": "视图", "inputs": [
            {"id": "SGD", "kind": "tensor2d"}, {"id": "Momentum", "kind": "tensor2d"},
        ], "outputs": []},
    }
    partial = {"add_nodes": [{"ref": "run", "type": "studyOptim"}, {"ref": "lr", "type": "slider"}],
               "wires": [{"from": "lr", "fromPort": "out", "to": "run", "toPort": "学习率"}]}
    with pytest.raises(ValueError, match="缺少必需输入.*地形"):
        ai_rule._check_mandatory_inputs(partial, port_map)
    # 五路输入齐全但仍未接任何视图：整块算得出却没有主图，应拦下。
    sliders = {f"s{i}": port for i, port in enumerate(["地形", "起点 x", "起点 y", "学习率", "步数"])}
    no_view = {
        "add_nodes": [{"ref": "run", "type": "studyOptim"}]
        + [{"ref": ref, "type": "slider"} for ref in sliders],
        "wires": [{"from": ref, "fromPort": "out", "to": "run", "toPort": port}
                  for ref, port in sliders.items()],
    }
    with pytest.raises(ValueError, match="没有接到观测视图"):
        ai_rule._check_mandatory_inputs(no_view, port_map)
    complete = {
        "add_nodes": no_view["add_nodes"] + [{"ref": "view", "type": "studyTrajectory"}],
        "wires": no_view["wires"] + [
            {"from": "run", "fromPort": "SGD", "to": "view", "toPort": "SGD"},
            {"from": "run", "fromPort": "SGD", "to": "view", "toPort": "Momentum"},
        ],
    }
    ai_rule._check_mandatory_inputs(complete, port_map)


def test_compose_falls_back_to_forged_skeleton_when_model_never_complies(monkeypatch):
    # 选型正确要求“现造”，但编排模型两次都不照做；末次应确定性补现造骨架而非整单失败。
    settings = SimpleNamespace(llm_api_key="test", llm_model="test", llm_provider="test",
                               llm_base_url="https://example.invalid/v1", llm_timeout_s=15)
    monkeypatch.setattr(ai_rule, "get_settings", lambda: settings)
    calls = []

    def fake_complete(**kwargs):
        calls.append(json.loads(kwargs["messages"][1]["content"]))
        if len(calls) == 1:
            kwargs["validator"]({
                "models": [{
                    "name": "缩放点积注意力",
                    "requirement": "对比缩放前后权重，并可切换头数和因果掩码",
                    "catalog_type": None,
                }],
                "support_types": ["slider", "universalStageView"],
            })
            return
        # 编排模型始终不现造，持续用不匹配的实现。
        raise ValueError("目录缺少「缩放点积注意力」；必须现造 aiRuleBlock，不能使用其他实验替代")

    monkeypatch.setattr(ai_rule, "complete_json", fake_complete)
    catalog = [
        {"type": "attentionAB", "title": "Attention · 缩放 A/B", "badge": "实验",
         "inputs": [{"id": "in", "label": "dₖ", "kind": "scalar"}],
         "outputs": [{"id": "out", "label": "缩放熵", "kind": "scalar"}]},
        {"type": "slider", "title": "滑杆", "badge": "源",
         "inputs": [], "outputs": [{"id": "out", "kind": "scalar"}]},
        {"type": "universalStageView", "title": "通用舞台", "badge": "视图",
         "inputs": [{"id": "in", "label": "输入"}], "outputs": []},
    ]
    plan = ai_rule.compose_workshop_canvas(
        "做一个 Transformer 缩放点积注意力与多头对照实验。对比缩放前后权重，可切换头数和因果掩码。",
        mode="compose", catalog=catalog, existing_nodes=[], existing_wires=[],
    )
    types = [node["type"] for node in plan["add_nodes"]]
    assert "aiRuleBlock" in types and "universalStageView" in types
    core = next(node for node in plan["add_nodes"] if node["type"] == "aiRuleBlock")
    assert core["rule_spec"]["preferredView"] == "panels"
    assert {port["id"] for port in core["rule_spec"]["inputs"]} == {"scale", "heads", "mask"}
    sliders = [node for node in plan["add_nodes"] if node["type"] == "slider"]
    assert len(sliders) == 3
    # 每个滑杆都连到对应的命名输入口。
    connected = {(wire["toPort"]) for wire in plan["wires"] if wire["to"] == core["ref"]}
    assert connected == {"scale", "heads", "mask"}


def test_builtin_skeleton_wires_all_inputs_and_trajectory_view(monkeypatch):
    # 选型正确锁定 studyOptim，但编排模型两次都不按要求接线；兜底骨架必须补齐五口输入并接轨迹视图。
    settings = SimpleNamespace(llm_api_key="test", llm_model="test", llm_provider="test",
                               llm_base_url="https://example.invalid/v1", llm_timeout_s=15)
    monkeypatch.setattr(ai_rule, "get_settings", lambda: settings)
    calls = []

    def fake_complete(**kwargs):
        calls.append(json.loads(kwargs["messages"][1]["content"]))
        if len(calls) == 1:
            kwargs["validator"]({
                "models": [{
                    "name": "优化器对照",
                    "requirement": "对比梯度下降与动量，用相同目标、初值和步数，可调学习率",
                    "catalog_type": "studyOptim",
                }],
                "support_types": ["slider", "studyTrajectory"],
            })
            return
        raise ValueError("「优化器对照」(studyOptim) 缺少必需输入：地形、起点 x；这些标量口必须逐一接线")

    monkeypatch.setattr(ai_rule, "complete_json", fake_complete)
    catalog = [
        {"type": "studyOptim", "title": "优化器更新轨迹", "badge": "变换",
         "inputs": [{"id": n, "kind": "scalar"} for n in ("地形", "起点 x", "起点 y", "学习率", "步数")],
         "outputs": [{"id": p, "kind": "tensor2d"} for p in ("SGD", "Momentum", "RMSProp", "Adam")]},
        {"type": "studyTrajectory", "title": "四种优化器轨迹", "badge": "视图",
         "inputs": [{"id": p, "kind": "tensor2d"} for p in ("SGD", "Momentum", "RMSProp", "Adam")],
         "outputs": []},
        {"type": "slider", "title": "滑杆", "badge": "源",
         "inputs": [], "outputs": [{"id": "out", "kind": "scalar"}]},
    ]
    plan = ai_rule.compose_workshop_canvas(
        "对比梯度下降与动量优化器。用相同目标、初值和步数，可调学习率。",
        mode="compose", catalog=catalog, existing_nodes=[], existing_wires=[],
    )
    types = [node["type"] for node in plan["add_nodes"]]
    assert "studyOptim" in types and "studyTrajectory" in types
    core_ref = next(node["ref"] for node in plan["add_nodes"] if node["type"] == "studyOptim")
    wired = {(wire["toPort"]) for wire in plan["wires"] if wire["to"] == core_ref}
    assert wired == {"地形", "起点 x", "起点 y", "学习率", "步数"}
    view_ref = next(node["ref"] for node in plan["add_nodes"] if node["type"] == "studyTrajectory")
    out_ports = {(wire["fromPort"]) for wire in plan["wires"]
                 if wire["from"] == core_ref and wire["to"] == view_ref}
    assert out_ports == {"SGD", "Momentum", "RMSProp", "Adam"}
    # 骨架已过必需输入校验，可直接应用。
    ai_rule._check_mandatory_inputs(plan, ai_rule._catalog_port_map(catalog))


def _kernel_catalog():
    return [
        {"type": "aiRuleBlock", "title": "AI 规则", "badge": "创作", "inputs": [], "outputs": []},
        {"type": "universalStageView", "title": "通用舞台", "badge": "视图",
         "inputs": [{"id": "in", "label": "输入"}], "outputs": []},
        {"type": "slider", "title": "滑杆", "badge": "源",
         "inputs": [], "outputs": [{"id": "out", "kind": "scalar"}]},
        {"type": "textNote", "title": "便签", "badge": "注释", "inputs": [], "outputs": []},
    ]


def test_kernel_attention_panorama_skips_all_model_calls(monkeypatch):
    # 命中已验收内核时不应触碰任何模型配置；数到模型调用即失败。
    def boom(**kwargs):  # pragma: no cover - 被调用即测试失败
        raise AssertionError("命中内核时不应调用模型")

    monkeypatch.setattr(ai_rule, "complete_json", boom)
    plan = ai_rule.compose_workshop_canvas(
        "做一个 Transformer 缩放点积注意力与多头对照实验。对比缩放前后权重，可切换头数和因果掩码。",
        mode="compose", catalog=_kernel_catalog(), existing_nodes=[], existing_wires=[],
    )
    core = next(node for node in plan["add_nodes"] if node["type"] == "aiRuleBlock")
    payload = core["rule_spec"]["payload"]
    assert payload["preferredView"] == "panels"
    assert {port["id"] for port in payload["inputs"]} == {"scale", "heads", "mask"}
    assert {control["key"] for control in payload["controls"]} == {"scale", "heads", "mask"}
    wired = {(wire["to"], wire["toPort"]) for wire in plan["wires"] if wire["to"] == core["ref"]}
    assert wired == {(core["ref"], "scale"), (core["ref"], "heads"), (core["ref"], "mask")}


def test_kernel_tcp_panorama_skips_all_model_calls(monkeypatch):
    monkeypatch.setattr(ai_rule, "complete_json",
                        lambda **kwargs: (_ for _ in ()).throw(AssertionError("不应调用模型")))
    plan = ai_rule.compose_workshop_canvas(
        "做一个 TCP 慢启动与拥塞避免全景实验。对照两种丢包场景的窗口演化，可调整阈值。",
        mode="compose", catalog=_kernel_catalog(), existing_nodes=[], existing_wires=[],
    )
    core = next(node for node in plan["add_nodes"] if node["type"] == "aiRuleBlock")
    payload = core["rule_spec"]["payload"]
    assert {control["key"] for control in payload["controls"]} == {"ssthresh", "lossRtt"}
    assert "cwnd" in payload["code"]


def test_kernel_miss_falls_through_to_model(monkeypatch):
    # 不相关描述不命中内核，应回到常规模型流程（这里直接让模型调用失败，验证确实走了模型）。
    called = {"n": 0}

    def fail(**kwargs):
        called["n"] += 1
        raise RuntimeError("模型被调用")

    monkeypatch.setattr(ai_rule, "get_settings", lambda: SimpleNamespace(
        llm_api_key="test", llm_model="test", llm_provider="test",
        llm_base_url="https://example.invalid/v1", llm_timeout_s=5))
    monkeypatch.setattr(ai_rule, "complete_json", fail)
    with pytest.raises(ai_rule.AiRuleUnavailable):
        ai_rule.compose_workshop_canvas(
            "搭建一个 RLC 串联交流电路谐振实验，可调节电阻、电感与电容。",
            mode="compose", catalog=_kernel_catalog(), existing_nodes=[], existing_wires=[],
        )
    assert called["n"] >= 1


def test_kernel_optimizer_reuses_builtin_without_model_calls(monkeypatch):
    monkeypatch.setattr(ai_rule, "complete_json",
                        lambda **kwargs: (_ for _ in ()).throw(AssertionError("不应调用模型")))
    catalog = _kernel_catalog() + [
        {"type": "studyOptim", "title": "优化器更新轨迹", "badge": "变换",
         "inputs": [{"id": n, "kind": "scalar"} for n in ("地形", "起点 x", "起点 y", "学习率", "步数")],
         "outputs": [{"id": p, "kind": "tensor2d"} for p in ("SGD", "Momentum", "RMSProp", "Adam")]},
        {"type": "studyTrajectory", "title": "四种优化器轨迹", "badge": "视图",
         "inputs": [{"id": p, "kind": "tensor2d"} for p in ("SGD", "Momentum", "RMSProp", "Adam")],
         "outputs": []},
    ]
    plan = ai_rule.compose_workshop_canvas(
        "对比梯度下降与动量优化器。用相同目标、初值和步数，可调学习率。",
        mode="compose", catalog=catalog, existing_nodes=[], existing_wires=[],
    )
    types = [node["type"] for node in plan["add_nodes"]]
    assert "studyOptim" in types and "studyTrajectory" in types
    core_ref = next(node["ref"] for node in plan["add_nodes"] if node["type"] == "studyOptim")
    assert {(wire["toPort"]) for wire in plan["wires"] if wire["to"] == core_ref} == {
        "地形", "起点 x", "起点 y", "学习率", "步数"}


def test_kernel_sliders_carry_real_ranges(monkeypatch):
    # 回归：内核滑杆必须带真实 min/max/step，否则上游探针取样退化（如 heads 恒为 1）会误判联动失败。
    monkeypatch.setattr(ai_rule, "complete_json", lambda **kwargs: None)
    plan = ai_rule.compose_workshop_canvas(
        "做一个 Transformer 缩放点积注意力与多头对照实验。对比缩放前后权重，可切换头数和因果掩码。",
        mode="compose", catalog=_kernel_catalog(), existing_nodes=[], existing_wires=[],
    )
    sliders = {node["ref"]: node for node in plan["add_nodes"] if node["type"] == "slider"}
    assert sliders
    for node in sliders.values():
        params = node.get("params") or {}
        assert {"v", "min", "max", "step"} <= params.keys(), node
    # 头数滑杆范围必须能真正取到 1 与 2 两组不同值。
    heads = next(node for node in sliders.values() if node.get("label") == "注意力头数")
    assert heads["params"]["min"] == 1 and heads["params"]["max"] == 2 and heads["params"]["step"] == 1
