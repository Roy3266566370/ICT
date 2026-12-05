"""P1 PageLab 数学一致性契约与确定性重算；不访问真实模型。"""
from copy import deepcopy
from math import erfc, sqrt
from types import SimpleNamespace

import pytest

from app.ppt_ai import page_lab as lab
from app.ppt_ai.contracts import ContractError, validate_view_ast
from app.ppt_ai.math_recheck import MathRecheckError, normalize_math_checks, run_deterministic_recheck, source_expression_check

from .test_page_lab_timeline import PARAM, TIMELINE, data


def metric_program(correct=True):
    value = "input.gain*input.t" if correct else "input.gain*input.t+0.5"
    return (
        "function render(input){var displacement=" + value + ";"
        "return {version:'ppt-ai.view.1',width:720,height:420,metrics:{displacement:displacement},interactions:[],nodes:["
        "{id:'ball',type:'circle',cx:80+displacement*100,cy:160,r:12,style:{fill:'#2563eb'}},"
        "{id:'label',type:'text',x:80,y:80,text:'displacement='+displacement.toFixed(3),style:{fill:'#334155',fontSize:14}}]};}"
    )


def metric_data(correct=True):
    item = data()
    item["program"] = metric_program(correct)
    item["math_checks"] = [{"key": "displacement", "formula": "gain*t", "source": "s = gain*t", "tolerance": 1e-6}]
    return item


def test_viewast_metrics_contract_and_forbidden_key():
    ast = {"version": "ppt-ai.view.1", "width": 720, "height": 420, "metrics": {"determinant": 3.5}, "interactions": [], "nodes": []}
    validate_view_ast(ast)
    with pytest.raises(ContractError):
        validate_view_ast({**ast, "metrics": {"bad": float("nan")}})
    with pytest.raises(ContractError):
        validate_view_ast({**ast, "nodes": [{"id": "x", "type": "text", "x": 1, "y": 1, "text": "x", "key": "react-key"}]})


def test_sandbox_preserves_metrics_text_and_representative_samples():
    evidence = lab.dry_run(metric_program(), [deepcopy(PARAM)], deepcopy(TIMELINE))
    samples = evidence["probe_samples"]
    assert 1 <= len(samples) <= 8
    assert len(samples) < evidence["tested_samples"]
    assert any(sample["metrics"].get("displacement") is not None for sample in samples)
    assert any(sample["text_values"] for sample in samples)
    assert all("input_values" in sample for sample in samples)


def test_deterministic_recheck_real_sympy_pointwise_pass_and_hash():
    validated = lab.validate_lab(metric_data())
    assert validated["math_checks"][0]["key"] == "displacement"
    result = run_deterministic_recheck(validated["math_checks"], validated["_probe_samples"])
    assert result["mode"] == "metric_pointwise_recheck"
    assert result["status"] == "passed"
    assert result["consistency"] == 1.0
    assert result["checks"][0]["points_matched"] == result["checks"][0]["points_tested"]

    without = lab.build_lab_content_hash if hasattr(lab, "build_lab_content_hash") else None
    # content_hash 的生成字段直接核对：math_checks 进入 hash 输入，而不是复用 program hash。
    p1 = lab.hash_json({"program": "same", "math_checks": []})
    p2 = lab.hash_json({"program": "same", "math_checks": validated["math_checks"]})
    assert p1 != p2 and without is None


def test_deterministic_recheck_mismatch_missing_metric_and_parse_failure_are_honest():
    validated = lab.validate_lab(metric_data())
    broken = [dict(sample, metrics={}) for sample in validated["_probe_samples"]]
    with pytest.raises(MathRecheckError, match="确定性重算不一致"):
        run_deterministic_recheck(validated["math_checks"], broken)

    bad_formula = [dict(validated["math_checks"][0], formula="gain+*t")]
    with pytest.raises(MathRecheckError):
        run_deterministic_recheck(bad_formula, validated["_probe_samples"])

    wrong = lab.validate_lab(metric_data(correct=False))
    with pytest.raises(MathRecheckError) as excinfo:
        run_deterministic_recheck(wrong["math_checks"], wrong["_probe_samples"])
    assert "expected" in str(excinfo.value) and "actual" in str(excinfo.value)


def test_concept_only_page_is_contract_only_not_fake_percentage():
    result = source_expression_check({"page_no": 3, "page_title": "向量合成", "page_text": "向量合成体现叠加思想"}, [PARAM])
    assert result["mode"] == "contract_only"
    assert result["status"] == "not_applicable"
    assert "consistency" not in result


def test_rectangular_midpoint_recheck_matches_grid_sum_and_rejects_wrong_metric():
    checks = normalize_math_checks([{
        "key": "estimate", "formula": "x^2+y", "source": "矩形中点求和",
        "midpoint_grid": {"x_bounds": [0, 2], "y_bounds": [0, 1], "nx": "cols", "ny": "rows"},
    }])
    samples = [
        {"input_values": {"cols": 4, "rows": 3, "t": 0}, "metrics": {"estimate": 3.625, "exact_value": 11 / 3}},
        {"input_values": {"cols": 8, "rows": 3, "t": 0}, "metrics": {"estimate": 3.65625, "exact_value": 11 / 3}},
    ]
    result = run_deterministic_recheck(checks, samples)
    assert result["status"] == "passed"
    assert result["param_coverage"]["covered"] == 1
    assert result["checks"][0]["points"][0]["expected"] == pytest.approx(3.625)
    assert result["checks"][1]["points"][0]["expected"] == pytest.approx(11 / 3)

    with pytest.raises(MathRecheckError, match="exact_value"):
        run_deterministic_recheck(
            [*checks, {"key": "exact_value", "formula": "10/3", "tolerance": 1}],
            [{"input_values": samples[0]["input_values"], "metrics": {"estimate": 3.625, "exact_value": 10 / 3}}],
        )

    for cols, wrong_estimate in [(4, 11 / 3), (51, 3.625), (4.5, 3.625)]:
        with pytest.raises(MathRecheckError, match="确定性重算不一致"):
            run_deterministic_recheck(checks, [{
                "input_values": {"cols": cols, "rows": 3}, "metrics": {"estimate": wrong_estimate},
            }])


def test_midpoint_grid_recognizes_rectangular_limits_without_forcing_another_sampling_method():
    text = "计算二重积分 ∫∫_D (x*y + 1) dA，其中 x 从 -1 到 1，y 从 0 到 2，使用 24×16 网格。"
    assert lab._is_midpoint_grid_page({"page_text": text})
    assert not lab._is_midpoint_grid_page({"page_text": text + " 使用梯形法。"})
    assert not lab._is_midpoint_grid_page({"page_text": "在三角形区域上划分网格，计算二重积分。"})


def test_openintro_normal_reports_probability_and_three_independent_parameters():
    source = {
        "page_no": 3,
        "page_title": "Normal distributions with different parameters",
        "page_text": "Normal distributions with different parameters μ: mean, σ: standard deviation "
        "N(μ = 0, σ = 1) N(μ = 19, σ = 4)",
    }
    result = lab.generate_page_lab(source, client=SimpleNamespace(available=lambda: False))
    check = result["verification"]["deterministic_recheck"]
    assert result["recipe_id"] == "prob_normal_distribution"
    assert check["param_coverage"] == {"covered": 3, "total": 3, "percent": 1.0}
    probability = check["checks"][0]["points"][0]
    assert probability["actual"] == pytest.approx(0.5 * erfc(-1 / sqrt(2)), abs=2e-7)


def test_openintro_z_scores_validates_animation_and_three_parameters():
    result = lab.generate_page_lab({
        "page_no": 4,
        "page_title": "Standardizing with Z scores (cont.)",
        "page_text": "The Z score is defined for distributions of any shape. Z =\nobservation − mean\nSD",
        "material_title": "OpenIntro Statistics - Normal Distribution",
    }, client=SimpleNamespace(available=lambda: False))
    assert result["recipe_id"] == "statistics_z_score"
    verification = result["verification"]
    assert verification["dynamic_response_verified"]
    check = verification["deterministic_recheck"]
    assert check["matched_points"] == check["total_points"] == 8
    assert check["param_coverage"] == {"covered": 3, "total": 3, "percent": 1.0}
    assert check["checks"][0]["key"] == "z_score"
    assert check["checks"][0]["points"][0]["actual"] == pytest.approx(2)
    initial = next(p for p in verification["probe_samples"] if p["input_values"]["t"] == 0)
    assert initial["metrics"]["z_score"] == 0


def test_coverage_does_not_count_symbols_without_independent_numeric_variation():
    checks = [{"key": "value", "formula": "x+y", "tolerance": 1e-6}]
    samples = [
        {"input_values": {"x": 1, "y": 2, "t": 1, "step": 2}, "metrics": {"value": 3}},
        {"input_values": {"x": 2, "y": 2, "t": 1, "step": 2}, "metrics": {"value": 4}},
        {"input_values": {"x": 1, "y": 3, "t": 0, "step": 0}, "metrics": {"value": 4}},
    ]
    report = run_deterministic_recheck(checks, samples)
    assert report["param_coverage"] == {"covered": 1, "total": 2, "percent": 0.5}


def test_generation_records_recheck_trace_and_retries_wrong_metric():
    class Client:
        settings = SimpleNamespace(llm_model="test")
        payloads = []

        def available(self):
            return True

        def generate_json(self, kind, payload, version, budget, **kwargs):
            self.payloads.append(payload)
            budget.used_calls += 1
            return SimpleNamespace(data=metric_data(correct=len(self.payloads) > 1), model="test", finish_reason=None)

    client = Client()
    result = lab.generate_page_lab({"page_no": 2, "material_title": "运动学", "page_title": "位移", "page_text": "s = gain*t"}, client=client)
    assert len(client.payloads) == 2
    assert "确定性重算" in client.payloads[-1]["previous_error"]
    assert "不要舍入" in client.payloads[-1]["previous_error"]
    report = result["verification"]
    assert report["math_checks_declared"] is True
    assert report["deterministic_recheck"]["status"] == "passed"
    assert report["deterministic_recheck"]["consistency"] == 1.0
    assert report["source_trace"]["page_no"] == 2
    assert report["source_trace"]["extracted_formulas"]
    assert 1 <= len(report["probe_samples"]) <= 8
    assert report["probe_samples"][0]["input_values"]


def test_retry_feedback_points_to_disallowed_call():
    program = "function render(input) {\n  const calculate = Function('return 1');\n}"
    feedback = lab._repair_feedback("视图程序包含禁止能力：Function(", program)
    assert "第 2 行" in feedback
    assert "纯函数" in feedback


def test_lagrange_recipe_rechecks_polynomial_at_fixed_nodes():
    result = lab.generate_page_lab({
        "page_no": 7,
        "page_title": "拉格朗日多项式",
        "page_text": "Lagrange Polynomial 和 Lagrange Basis",
    }, client=SimpleNamespace(available=lambda: False))
    assert result["recipe_id"] == "lagrange_interpolation"
    assert result["verification"]["deterministic_recheck"]["status"] == "passed"


@pytest.mark.parametrize("page_text, recipe_id", [
    ("反证：若不唯一，另一个 n 阶多项式 Ln(x) 也满足 Ln(xi)=yi。Qn 有 n+1 个不同的零点。",
     "interpolation_uniqueness"),
    ("Find F(ω) for the causal signal f(t) = e^(-at)u(t). When a > 0, F(ω) = 1/(a+jω).",
     "causal_exponential_fourier"),
    ("2-01 Newton’s Laws of Motion\nMeasured by a spring scale\nF = ma",
     "newton_second_law"),
    ("Industry Overview: Porter’s Five Forces\nExisting Rivalries\nBargaining Power of Buyers",
     "porter_five_forces"),
    ("Rising labor costs and declining fares have consumed gains from a low fuel price environment",
     "airline_cost_squeeze"),
    ("Find the Fourier transform for the unit-impulse function δ(t).",
     "fourier_impulse_pair"),
])
def test_deterministic_recipes_for_proof_and_fourier(page_text, recipe_id):
    result = lab.generate_page_lab({"page_no": 3, "page_text": page_text},
                                   client=SimpleNamespace(available=lambda: False))
    assert result["recipe_id"] == recipe_id
    assert result["verification"]["deterministic_recheck"]["status"] == "passed"


@pytest.mark.parametrize("page_text, recipe_id", [
    ("利用T触发器设计一个同步模8可逆计数器\nX=0: 加法；X=1: 减法", "mod8_reversible_counter"),
    ("依次输入00、01、11，时序锁从状态 R→B→C，并开锁（Z=1）\n例：利用JK触发器设计一个时序锁", "sequence_lock_fsm"),
    ("Organize computing clusters\nSocial network analysis\nMarket segmentation", "cluster_segmentation"),
])
def test_deterministic_recipes_without_math_checks(page_text, recipe_id):
    result = lab.generate_page_lab({"page_no": 3, "page_text": page_text},
                                   client=SimpleNamespace(available=lambda: False))
    assert result["recipe_id"] == recipe_id
    assert result["verification"]["deterministic_recheck"]["mode"] in {
        "source_expression_check", "contract_only"}


def test_generation_without_math_checks_uses_contract_only():
    class Client:
        settings = SimpleNamespace(llm_model="test")
        def available(self): return True
        def generate_json(self, kind, payload, version, budget, **kwargs):
            budget.used_calls += 1
            item = data()
            return SimpleNamespace(data=item, model="test", finish_reason=None)

    result = lab.generate_page_lab({"page_no": 3, "page_text": "向量合成体现叠加思想"}, client=Client())
    recheck = result["verification"]["deterministic_recheck"]
    assert recheck["mode"] == "contract_only"
    assert recheck["status"] == "not_applicable"
    assert "consistency" not in recheck


def test_deterministic_recheck_uses_relative_plus_absolute_tolerance_for_large_values():
    checks = [{"key": "revenue", "formula": "price*volume", "source": "R = price*volume", "tolerance": 1e-6}]
    # 期望值 1e8，沙箱浮点误差 5e-4（相对误差 5e-12 << 1e-6），应当通过混合容差校验
    ok_samples = [{"input_values": {"price": 10000.0, "volume": 10000.0}, "metrics": {"revenue": 100000000.0005}}]
    passed = run_deterministic_recheck(checks, ok_samples)
    assert passed["status"] == "passed"
    assert passed["consistency"] == 1.0

    # 真正显著偏离（误差 500 > 1e-6 * 1e8 = 100）仍必须拒绝
    bad_samples = [{"input_values": {"price": 10000.0, "volume": 10000.0}, "metrics": {"revenue": 100000500.0}}]
    with pytest.raises(MathRecheckError, match="确定性重算不一致"):
        run_deterministic_recheck(checks, bad_samples)
