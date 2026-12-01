"""本页学习问答：实验操控动作白名单校验、边界钳位与向后兼容测试。"""
from __future__ import annotations

from types import SimpleNamespace

from app.ppt_ai import page_qa


def _fake_pages():
    return [{"page_no": 1, "title": "抛体运动", "text": "带阻力抛体", "_image": "data:image/png;base64,AA=="}]


def test_answer_question_sanitizes_and_clamps_experiment_actions(monkeypatch):
    captured = {}

    class FakeClient:
        settings = SimpleNamespace()

        def __init__(self, vision_only=True):
            pass

        def generate_json(self, task, payload, version, budget, **kwargs):
            captured["payload"] = payload
            captured["version"] = version
            return SimpleNamespace(
                data={
                    "answer": "已为你把初速度调到最大，并切到理想无阻力预设。",
                    "pages": [1],
                    "actions": [
                        # 合法调参（越界值 999 应被钳位到 max=50，未知参数 bogus 应被丢弃）
                        {"node_id": "ws_1", "type": "set_params", "params": {"v0": 999, "bogus": 5}, "summary": "增大初速度"},
                        # 合法预设
                        {"node_id": "ws_1", "type": "apply_preset", "preset_id": "ideal", "summary": "无阻力"},
                        # 非法预设（应丢弃）
                        {"node_id": "ws_1", "type": "apply_preset", "preset_id": "not_exist"},
                        # 合法时间轴（越界 1.5 应钳位到 1.0）
                        {"node_id": "demo_1", "type": "set_time", "t": 1.5},
                        # 非法 node_id（应丢弃）
                        {"node_id": "unknown_node", "type": "reset"},
                    ],
                }
            )

    monkeypatch.setattr(page_qa, "PPTAIClient", FakeClient)
    monkeypatch.setattr(page_qa, "vision_profile", lambda _s: SimpleNamespace(available=True))

    experiments = [
        {
            "node_id": "ws_1",
            "kind": "workshop_plugin",
            "title": "阻力抛体",
            "params": [{"key": "v0", "label": "初速度", "value": 15, "min": 1, "max": 50}],
            "presets": [{"id": "ideal", "label": "理想无阻力"}],
        },
        {
            "node_id": "demo_1",
            "kind": "demo",
            "title": "插值实验",
            "params": [],
            "presets": [],
            "has_timeline": True,
            "timeline_t": 0.0,
        },
    ]

    ans = page_qa.answer_question(1, _fake_pages(), "把初速度拉满并切无阻力", [], experiments=experiments)
    assert captured["version"] == "page-learning-qa.3"
    assert "mounted_experiments" in captured["payload"]
    assert len(ans.actions) == 3
    assert ans.actions[0].type == "set_params"
    assert ans.actions[0].params == {"v0": 50.0}
    assert ans.actions[1].type == "apply_preset"
    assert ans.actions[1].preset_id == "ideal"
    assert ans.actions[2].type == "set_time"
    assert ans.actions[2].t == 1.0


def test_answer_question_without_experiments_drops_any_model_actions(monkeypatch):
    class FakeClient:
        settings = SimpleNamespace()

        def __init__(self, vision_only=True):
            pass

        def generate_json(self, task, payload, version, budget, **kwargs):
            return SimpleNamespace(
                data={
                    "answer": "第 1 页介绍了抛体运动方程。",
                    "pages": [1],
                    "actions": [{"node_id": "ws_1", "type": "reset"}],
                }
            )

    monkeypatch.setattr(page_qa, "PPTAIClient", FakeClient)
    monkeypatch.setattr(page_qa, "vision_profile", lambda _s: SimpleNamespace(available=True))

    ans = page_qa.answer_question(1, _fake_pages(), "这页讲什么？", [])
    assert ans.pages == [1]
    assert ans.actions == []


def test_normalize_math_markdown_repairs_json_escaped_matrix_and_delimiters():
    garbled = (
        "用矩阵 [ A(a,b)=\\begin{bmatrix}a&b\\0&1\\end{bmatrix} ] 作用在 \\(v=(1,1)\\) 上，"
        "控制字符 \x08egin{bmatrix}1\\1\\end{bmatrix} 与 \x0crac{1}{2} 也应恢复。"
    )
    fixed = page_qa.normalize_math_markdown(garbled)
    assert "$$" in fixed
    assert r"a&b\\0&1" in fixed
    assert r"$v=(1,1)$" in fixed
    assert r"\begin{bmatrix}1\\1\end{bmatrix}" in fixed
    assert r"\frac{1}{2}" in fixed


def test_answer_question_disables_thinking_and_sends_single_primary_image(monkeypatch):
    seen = {}

    class FakeClient:
        settings = SimpleNamespace()

        def __init__(self, vision_only=True):
            pass

        def generate_json(self, task, payload, version, budget, **kwargs):
            seen["thinking"] = kwargs.get("thinking")
            seen["image_count"] = len(kwargs.get("image_urls") or [])
            seen["max_output_tokens"] = kwargs.get("max_output_tokens")
            return SimpleNamespace(data={"answer": "第 2 页讲矩阵变换 $Av=(a+b,1)$。", "pages": [2], "actions": []})

    monkeypatch.setattr(page_qa, "PPTAIClient", FakeClient)
    monkeypatch.setattr(page_qa, "vision_profile", lambda _s: SimpleNamespace(available=True))

    pages = [
        {"page_no": 1, "title": "P1", "text": "前页", "_image": "data:image/png;base64,P1=="},
        {"page_no": 2, "title": "P2", "text": "当前页", "_image": "data:image/png;base64,P2=="},
        {"page_no": 3, "title": "P3", "text": "后页", "_image": "data:image/png;base64,P3=="},
    ]
    ans = page_qa.answer_question(2, pages, "公式啥意思", [])
    assert ans.pages == [2]
    assert seen["thinking"] is False
    assert seen["image_count"] == 1
    assert seen["max_output_tokens"] == 1000
