"""验证 page_lab 三层路由、数据化多学科配方库、参数槽位抽取、越界/重叠校验与本地颜色修复。"""

from __future__ import annotations

from threading import Lock
from types import SimpleNamespace
from typing import Any, Mapping
import pytest

from app.ppt_ai.client import PPTAIResponse
from app.ppt_ai.lab_recipes import (
    RECIPE_CATALOG,
    build_recipe_skeleton_lab,
    clear_deck_recipe_context,
    extract_page_slots,
    get_deck_recipe_hint,
    remember_deck_recipe_context,
    route_page_recipe,
)
from app.ppt_ai.math_recheck import run_deterministic_recheck
from app.ppt_ai.page_lab import PageLabError, generate_page_lab, validate_lab


def test_recommended_recipe_is_cached_by_background_worker(monkeypatch, tmp_path):
    from sqlalchemy import create_engine, text
    from sqlalchemy.orm import sessionmaker

    from app.api import routes_ppt_ai
    from app.db import session
    from app.ppt_ai import page_lab

    engine = create_engine('sqlite://')
    monkeypatch.setattr(session, 'get_session_factory', lambda: sessionmaker(bind=engine))
    monkeypatch.setattr(page_lab, 'CACHE_DIR', tmp_path)
    monkeypatch.setattr(routes_ppt_ai, 'threading', SimpleNamespace(
        Thread=lambda *, target, **_: SimpleNamespace(start=target), Lock=Lock,
    ))
    material_id = 'mat_pregen_recipe'

    def collect(db, material, page, title):
        assert db.scalar(text('SELECT 1')) == 1
        return {'page_no': page, 'page_title': title, 'page_text': '线性变换矩阵 A = [[2,0],[0,3]]'}

    monkeypatch.setattr(routes_ppt_ai, 'collect_page_context', collect)
    monkeypatch.setattr(routes_ppt_ai, 'PPTAIClient', lambda: SimpleNamespace(available=lambda: False))
    try:
        routes_ppt_ai._pregenerate_recipe_labs_async(material_id, '线性代数矩阵变换', [1])
        cached = page_lab.load_cached_lab(material_id, 1)
        assert cached is not None and cached['context_hash']
        assert (material_id, 1) not in routes_ppt_ai._PREGEN_ACTIVE
    finally:
        routes_ppt_ai._PREGEN_ACTIVE.discard((material_id, 1))
        engine.dispose()


def test_extract_page_slots_parses_matrix_normal_and_scalars():
    slots_mat = extract_page_slots(
        {"page_title": "矩阵变换", "page_text": "设变换矩阵 A = [[2, -1], [0.5, 1.5]] 作用在单位正方形上"}
    )
    assert slots_mat["matrix"] == [2.0, -1.0, 0.5, 1.5]
    assert slots_mat["data_origin"] == "extracted"

    slots_latex = extract_page_slots(
        {"page_title": "剪切矩阵", "page_text": r"$$A=\begin{bmatrix}1 & 1.2 \\ 0 & 1\end{bmatrix}$$"}
    )
    assert slots_latex["matrix"] == [1.0, 1.2, 0.0, 1.0]

    slots_norm = extract_page_slots(
        {"page_title": "正态分布", "page_text": "设随机变量 X ~ N(1.5, 0.6^2)"}
    )
    assert slots_norm["mu"] == 1.5
    assert slots_norm["sigma"] == 0.6
    assert slots_norm["data_origin"] == "extracted"


def test_matrix_order_page_compares_rotation_and_scaling_without_neighbour_hint():
    context = {
        "material_title": "用空间视角",
        "page_title": "PROLOGUE",
        "page_no": 5,
        "page_text": "平面上画一个矩形。先转再拉，和先拉再转，得到的形状一般并不相同。交换律失效的样子。",
    }
    decision = route_page_recipe(context)
    assert decision.recipe and decision.recipe.id == "linalg_transform_order"
    lab = generate_page_lab(context, client=SimpleNamespace(available=lambda: False))
    report = lab["verification"]
    assert lab["data_origin"] == "sample"
    assert report["deterministic_recheck"]["status"] == "passed"
    probes = report["probe_samples"]
    assert any(p["input_values"]["t"] == 1 and p["metrics"]["order_gap"] > 0 for p in probes)
    assert any(p["input_values"]["t"] == 0 and p["metrics"]["order_gap"] == 0 for p in probes)


@pytest.mark.parametrize(("title", "body", "expected"), [
    ("01 · 矩阵乘向量", "拿输入坐标去组合矩阵的各列。", "linalg_matrix_transform"),
    ("01 · 矩阵乘矩阵", "相乘是两次动作接成一次。", "linalg_transform_order"),
    ("01 · 矩阵加法", "同一个输入 v，两条路各走一次，结果再叠起来。", "linalg_matrix_addition"),
    ("02 · 奇异值分解", "单位圆经过旋转、缩放和再次旋转。", "linalg_svd_steps"),
    ("03 · 行列式", "绝对值是面积倍率，符号反映定向。", "linalg_determinant"),
    ("03 · 维度与秩", "秩 = 输出实际张成的维度。", None),
    ("01 · 特征向量", "矩阵 A = [[2, 1], [1, 2]] 作用在向量上，哪些方向不变？", None),
    ("04 · 条件数", "求逆会放大误差。行列式非零也不一定稳定。", None),
    ("04 · 换基关系", "不同的矩阵描述同一个动作。特征值、行列式、秩不变。", None),
    ("目录", "矩阵乘矩阵、矩阵加法、奇异值分解、行列式、求逆。", None),
])
def test_matrix_deck_routes_by_page_topic(title, body, expected):
    context = {"page_title": title, "page_text": body, "material_title": "用空间视角理解矩阵运算"}
    hint = {"recipe_id": "linalg_matrix_transform", "discipline": "linear_algebra"}
    decision = route_page_recipe(context, deck_hint=hint)
    assert (decision.recipe.id if decision.recipe else None) == expected


def test_unfocused_matrix_cache_is_refreshed_without_discarding_other_experiments(monkeypatch, tmp_path):
    from app.ppt_ai import page_lab

    monkeypatch.setattr(page_lab, "CACHE_DIR", tmp_path)
    material = "mat_old_matrix"
    cache = tmp_path / material
    cache.mkdir()
    (cache / "p1.json").write_text('{"version":"ppt-ai.page-lab.3","recipe_id":"linalg_matrix_transform"}')
    (cache / "p2.json").write_text('{"version":"ppt-ai.page-lab.3","recipe_id":"linalg_svd_steps"}')
    assert page_lab.load_cached_lab(material, 1) is None
    assert page_lab.load_cached_lab(material, 2)["recipe_id"] == "linalg_svd_steps"

    current = {"version": page_lab.PAGE_LAB_VERSION, "recipe_id": "linalg_matrix_transform"}
    page_lab.save_cached_lab(material, 1, current)
    assert page_lab.load_cached_lab(material, 1) == current


def test_deck_title_and_nearby_page_do_not_supply_a_missing_topic():
    from app.ppt_ai.page_lab import page_lab_cache_matches

    context = {
        "page_no": 2,
        "material_title": "正态分布与累积概率：normal distribution Gaussian",
        "page_title": "另一个案例",
        "page_text": "提醒：并非每种数据都应该假设服从正态分布。",
    }
    hint = {"recipe_id": "prob_normal_distribution", "discipline": "probability"}
    assert route_page_recipe(context, deck_hint=hint).recipe is None
    assert not page_lab_cache_matches({"recipe_id": "prob_normal_distribution"}, context, "mat_weak_topic")


@pytest.mark.parametrize("text", [
    "平抛运动：初速度为 10 m/s，离地高度 5 m，求物体的位置。",
    "抛体运动：初速度 v0 = 36 km/h，发射角 30°，求水平射程。",
])
def test_projectile_template_does_not_assume_unsupported_launch_or_units(text):
    assert route_page_recipe({"page_title": text, "page_text": text}).recipe is None


def test_double_integral_does_not_use_the_single_variable_template():
    context = {"page_title": "Double integral on a rectangle",
               "page_text": "Integrate x^2 + y over a rectangle using a rectangular grid."}
    assert route_page_recipe(context).recipe is None


@pytest.mark.parametrize("spec", RECIPE_CATALOG, ids=lambda s: s.id)
def test_every_recipe_passes_sandbox_view_ast_and_math_recheck(spec):
    context = {
        "page_no": 1,
        "page_title": spec.default_title,
        "page_text": " ".join(spec.keywords[:3]),
    }
    slots = extract_page_slots(context)
    skeleton = build_recipe_skeleton_lab(spec, context, slots)
    telemetry: dict[str, Any] = {}
    lab = validate_lab(skeleton, telemetry=telemetry)
    probes = list(lab.pop("_probe_samples", []))
    if lab.get("math_checks"):
        recheck = run_deterministic_recheck(lab["math_checks"], probes)
        assert recheck["status"] == "passed"
    assert telemetry["view_ast_valid"] is True
    assert telemetry["out_of_bounds_ratio"] == 0.0
    assert telemetry["text_overlap_count"] == 0


def test_generate_page_lab_hits_linalg_recipe_emits_skeleton_and_uses_lightweight_fill():
    clear_deck_recipe_context()
    seen_events: list[str] = []
    llm_calls: list[dict[str, Any]] = []

    class FakeRecipeClient:
        settings = SimpleNamespace(llm_model="fast-text")

        def available(self) -> bool:
            return True

        def generate_json(self, task_type: str, payload: Mapping[str, Any], version: str, budget, **kwargs: Any):
            llm_calls.append({"task_type": task_type, "max_output_tokens": kwargs.get("max_output_tokens")})
            return PPTAIResponse(
                data={
                    "title": "矩阵 A 的空间形变与行列式",
                    "summary": "拖动蓝橙基向量观察平行四边形面积变化。",
                    "stop_labels": ["单位正方形", "基向量形变中", "最终平行四边形"],
                    "explain": ["第一列决定 e1 的落点", "行列式等于有向面积"],
                },
                raw_text="{}",
                used_calls=1,
                prompt_tokens=20,
                completion_tokens=40,
                finish_reason="stop",
                model="fast-text",
            )

    ctx = {
        "page_no": 1,
        "page_title": "用空间视角理解矩阵运算",
        "page_text": "矩阵 A = [[1, 1], [0, 1]] 作用在向量上，det(A) = ad - bc。",
    }
    lab = generate_page_lab(
        ctx,
        client=FakeRecipeClient(),  # type: ignore[arg-type]
        material_id="mat_la_01",
        on_event=lambda ev, _p: seen_events.append(ev),
    )
    assert "skeleton" in seen_events
    assert len(llm_calls) == 1
    assert llm_calls[0]["task_type"] == "page_lab_recipe_fill"
    assert llm_calls[0]["max_output_tokens"] <= 800
    assert lab["recipe_id"] == "linalg_matrix_transform"
    assert lab["data_origin"] == "extracted"
    assert lab["generator"]["pipeline"] == "recipe_guided"
    assert len(lab["presets"]) >= 4
    # 验证同课件上下文记忆已写入，供下一页共享主题
    hint = get_deck_recipe_hint("mat_la_01", 2)
    assert hint is not None
    assert hint["recipe_id"] == "linalg_matrix_transform"
    clear_deck_recipe_context()


def test_validate_lab_auto_repairs_short_hex_and_rejects_severe_oob():
    # 短十六进制颜色 #fff 与 rgb(...) 应由本地代码自动修复而非抛错
    repaired = validate_lab(
        {
            "title": "自动修色测试",
            "summary": "验证颜色规范化",
            "params": [{"id": "k", "label": "系数", "min": 1, "max": 5, "step": 1, "default": 2}],
            "timeline": {"duration_s": 4, "stops": [{"t": 0, "label": "起"}, {"t": 1, "label": "终"}]},
            "program": (
                "function render(input){var x=100+input.t*input.k*40;"
                "return {version:'ppt-ai.view.1',width:720,height:420,interactions:[],nodes:["
                "{id:'c',type:'circle',cx:x,cy:200,r:20,style:{fill:'rgb(37, 99, 235)',stroke:'#fff',strokeWidth:2}}"
                "]};}"
            ),
        }
    )
    assert "#2563eb" in repaired["program"]
    assert "#ffffff" in repaired["program"]

    # 严重越界画布应被 dry_run 拦截
    with pytest.raises(PageLabError, match="越界"):
        validate_lab(
            {
                "title": "严重越界测试",
                "summary": "应拦截",
                "params": [{"id": "k", "label": "系数", "min": 1, "max": 5, "step": 1, "default": 2}],
                "timeline": {"duration_s": 4, "stops": [{"t": 0, "label": "起"}, {"t": 1, "label": "终"}]},
                "program": (
                    "function render(input){var x=900+input.t*input.k*50;"
                    "return {version:'ppt-ai.view.1',width:720,height:420,interactions:[],nodes:["
                    "{id:'c1',type:'circle',cx:x,cy:600,r:30,style:{fill:'#2563eb'}},"
                    "{id:'c2',type:'rect',x:800,y:500,w:100,h:100,style:{fill:'#c4622d'}}"
                    "]};}"
                ),
            }
        )


def test_deck_context_preference_influences_next_page_route():
    clear_deck_recipe_context()
    remember_deck_recipe_context(
        "mat_pref",
        1,
        "linalg_matrix_transform",
        discipline="linear_algebra",
        param_overrides={"a": 2.0},
    )
    hint = get_deck_recipe_hint("mat_pref", 2)
    decision = route_page_recipe(
        {"page_title": "线性变换案例 2", "page_text": "观察矩阵对向量的作用"},
        deck_hint=hint,
    )
    assert decision.recipe is not None
    assert decision.recipe.id == "linalg_matrix_transform"
    assert decision.used_deck_hint is True
    clear_deck_recipe_context()


def test_validate_lab_tolerates_short_or_empty_math_checks_formula():
    lab = validate_lab(
        {
            "title": "短公式容错测试",
            "summary": "验证空/超短 math_checks 不会直接炸毁有效实验",
            "params": [{"id": "a", "label": "参数 a", "min": 1, "max": 5, "step": 1, "default": 2}],
            "timeline": {"duration_s": 4, "stops": [{"t": 0, "label": "起"}, {"t": 1, "label": "终"}]},
            "math_checks": [
                {"key": "bad_empty", "formula": ""},
                {"key": "ok_short", "formula": "a"},
            ],
            "program": (
                "function render(input){var x=100+input.t*input.a*40;"
                "return {version:'ppt-ai.view.1',width:720,height:420,metrics:{ok_short:input.a},interactions:[],nodes:["
                "{id:'c',type:'circle',cx:x,cy:200,r:18,style:{fill:'#2563eb'}}"
                "]};}"
            ),
        }
    )
    assert len(lab["math_checks"]) == 1
    assert lab["math_checks"][0]["key"] == "ok_short"
    assert lab["math_checks"][0]["formula"] == "a"


def test_validate_scene_demo_accepts_recipe_lab_and_roundtrips():
    from app.documents.inline_systems import validate_scene_demo

    client = SimpleNamespace(available=lambda: False)
    context = {
        "page_no": 1,
        "page_title": "线性代数 · 矩阵变换",
        "page_text": "矩阵变换：A = [[1.5, 0.8], [0, 1]]，观察行列式 det(A)=ad-bc",
        "figure_summary": [],
        "material_title": "线代课件",
    }
    lab = generate_page_lab(context, client=client, use_recipes=True)
    demo_payload = {k: v for k, v in lab.items() if k != "verification"}

    first = validate_scene_demo(demo_payload)
    assert first is not None
    assert "_probe_samples" not in first
    assert first["recipe_id"] == "linalg_matrix_transform"
    assert first["data_origin"] == "extracted"
    assert len(first["presets"]) >= 3
    assert first["math_checks"]

    # 模拟文档二次保存（round-trip），确认不会因为内部字段泄漏而 422
    second = validate_scene_demo(first)
    assert second is not None
    assert "_probe_samples" not in second
    assert second["recipe_id"] == "linalg_matrix_transform"
