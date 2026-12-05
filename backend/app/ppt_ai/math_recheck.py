"""PageLab 数学一致性确定性重算（不依赖 LLM）。"""
from __future__ import annotations

import json
import math
import re
from typing import Any, Mapping

from ..labs.expr import FUNCTIONS, ExprError, parse_expression, safe_float


class MathRecheckError(ValueError):
    pass


def _clip(text: str, limit: int) -> str:
    text = re.sub(r"\s+", " ", text or "").strip()
    return text if len(text) <= limit else text[: limit - 1] + "…"


_METRIC_KEY = re.compile(r"^[A-Za-z][A-Za-z0-9_]{0,31}$")


def normalize_math_checks(raw: Any, *, tolerant: bool = False) -> list[dict[str, Any]]:
    if raw in (None, []):
        return []
    if not isinstance(raw, list):
        if tolerant:
            return []
        raise MathRecheckError("math_checks 必须是 0~4 条数组")
    if len(raw) > 4 and not tolerant:
        raise MathRecheckError("math_checks 必须是 0~4 条数组")
    checks: list[dict[str, Any]] = []
    seen: set[str] = set()
    for item in raw[:4]:
        if not isinstance(item, Mapping):
            if tolerant:
                continue
            raise MathRecheckError("math_checks 每项必须是对象")
        key = str(item.get("key") or "").strip()
        if not _METRIC_KEY.match(key) or key in seen:
            if tolerant:
                continue
            raise MathRecheckError(f"math_checks.key 不合法或重复：{key!r}")
        formula = str(item.get("formula") or "").strip()
        if not 1 <= len(formula) <= 480:
            if tolerant:
                continue
            raise MathRecheckError("math_checks.formula 必须是 1~480 字符")
        tolerance = item.get("tolerance", 1e-6)
        if isinstance(tolerance, bool) or not isinstance(tolerance, (int, float)) or not 0 < float(tolerance) <= 1:
            if tolerant:
                tolerance = 1e-6
            else:
                raise MathRecheckError("math_checks.tolerance 必须是 0~1 的有限正数")
        seen.add(key)
        checks.append({
            "key": key,
            "formula": formula,
            "source": _clip(str(item.get("source") or ""), 240),
            "tolerance": float(tolerance),
        })
    return checks


def select_probe_samples(inputs: list[dict[str, float]], samples: list[Mapping[str, Any]], params: list[dict[str, Any]], limit: int = 8) -> list[dict[str, Any]]:
    """跨默认值、参数边界与时间检查点抽取最多 8 个代表性服务端样本。"""
    if len(samples) <= limit:
        chosen = list(range(len(samples)))
    else:
        group_count = 1 + 2 * len(params)
        per_group = max(1, len(inputs) // group_count)
        groups = list(range(group_count)) if group_count <= limit else sorted({
            round(i * (group_count - 1) / (limit - 1)) for i in range(limit)
        })
        chosen = []
        for group in groups:
            idx = min((group + 1) * per_group - 1, len(samples) - 1)
            if idx not in chosen:
                chosen.append(idx)
        for idx in range(len(samples)):
            if len(chosen) >= limit:
                break
            if idx not in chosen:
                chosen.append(idx)
    output: list[dict[str, Any]] = []
    for idx in chosen[:limit]:
        sample = samples[idx]
        metrics = sample.get("metrics") if isinstance(sample.get("metrics"), Mapping) else {}
        output.append({
            "input_values": dict(sample.get("input_values") or inputs[idx]),
            "metrics": {
                str(k): v for k, v in metrics.items()
                if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(float(v))
            },
            "text_values": list(sample.get("text_values") or [])[:12],
        })
    return output


def _formula_candidates(page_text: str) -> list[str]:
    pattern = re.compile(r"(?P<lhs>[A-Za-z][A-Za-z0-9_]{0,20}(?:\([^)]{1,20}\))?)\s*=\s*(?P<rhs>[A-Za-z0-9_+\-*/^().,\s×÷−π∞]{2,100})")
    found: list[str] = []
    for match in pattern.finditer(page_text or ""):
        rhs = re.sub(r"\s+", "", match.group("rhs")).strip(".,，")
        lhs = re.sub(r"\s+", "", match.group("lhs"))
        item = f"{lhs} = {rhs}"
        if rhs and item not in found:
            found.append(item)
        if len(found) >= 4:
            break
    return found


def build_source_trace(source_context: Mapping[str, Any]) -> dict[str, Any]:
    page_text = str(source_context.get("page_text") or "")
    return {
        "material_title": str(source_context.get("material_title") or ""),
        "page_no": int(source_context.get("page_no") or 0),
        "page_title": str(source_context.get("page_title") or ""),
        "source_text_excerpt": _clip(page_text, 240),
        "extracted_formulas": _formula_candidates(page_text),
    }


def source_expression_check(source_context: Mapping[str, Any], params: list[dict[str, Any]]) -> dict[str, Any]:
    formulas = build_source_trace(source_context)["extracted_formulas"]
    if not formulas:
        return {
            "mode": "contract_only",
            "status": "not_applicable",
            "note": "本页未提取到可核对公式，模型也未声明可重算 metric；仅完成契约与安全校验，不进行数学一致性百分比裁决",
            "extracted_formulas": [],
            "param_coverage": {"covered": 0, "total": len(params), "percent": 0.0},
        }
    parsed = 0
    parseable: list[str] = []
    param_ids = {p["id"] for p in params}
    covered: set[str] = set()
    for item in formulas:
        rhs = item.split("=", 1)[-1].strip()
        tokens = set(re.findall(r"[A-Za-z][A-Za-z0-9_]*", rhs))
        variables = tuple(sorted((tokens - set(FUNCTIONS) - {"pi", "e"}) | param_ids | set("xyz")))
        try:
            expression = parse_expression(rhs.replace("×", "*").replace("÷", "/").replace("−", "-").replace("π", "pi"), variables=variables)
            parsed += 1
            parseable.append(item)
            covered.update(str(symbol) for symbol in expression.free_symbols if str(symbol) in param_ids)
        except ExprError:
            continue
    coverage = round(len(covered) / len(param_ids), 4) if param_ids else 0.0
    return {
        "mode": "source_expression_check",
        "status": "passed" if parsed else "limited",
        "note": "仅核对原页表达式与参数映射，未声明可重算 metric，未进行数值一致性裁决",
        "extracted_formulas": formulas,
        "parseable_formulas": parseable,
        "param_coverage": {"covered": len(covered), "total": len(param_ids), "percent": coverage},
    }


def run_deterministic_recheck(math_checks: list[dict[str, Any]], probe_samples: list[dict[str, Any]]) -> dict[str, Any]:
    """用受限 SymPy 表达式对真实沙箱样本逐点重算。"""
    results: list[dict[str, Any]] = []
    total_points = matched_points = 0
    first_error: dict[str, Any] | None = None
    current_formula = ""
    sample_variables = sorted({name for sample in probe_samples for name in (sample.get("input_values") or {})})
    parameters = set(sample_variables) - {"t", "step"}
    covered: set[str] = set()
    try:
        for check in math_checks:
            current_formula = check["formula"]
            expression = parse_expression(check["formula"], variables=tuple(sample_variables))
            points: list[dict[str, Any]] = []
            matched_probes: dict[str, dict[tuple[tuple[str, float], ...], list[tuple[float, float, float]]]] = {
                str(symbol): {} for symbol in expression.free_symbols if str(symbol) in parameters
            }
            check_total = check_matched = 0
            for sample in probe_samples:
                inputs = sample.get("input_values") or {}
                missing = sorted(str(symbol) for symbol in expression.free_symbols if str(symbol) not in inputs)
                substitutions = {symbol: inputs[str(symbol)] for symbol in expression.free_symbols if str(symbol) in inputs}
                expected = None if missing else safe_float(expression.subs(substitutions))
                actual_raw = (sample.get("metrics") or {}).get(check["key"])
                actual = float(actual_raw) if isinstance(actual_raw, (int, float)) and not isinstance(actual_raw, bool) and math.isfinite(float(actual_raw)) else None
                error = abs(actual - expected) if actual is not None and expected is not None else None
                tol = float(check.get("tolerance") or 1e-6)
                matched = error is not None and error <= max(tol, tol * abs(expected))
                check_total += 1
                check_matched += int(matched)
                if matched and actual is not None and expected is not None:
                    for name, groups in matched_probes.items():
                        held_fixed = tuple(sorted((key, value) for key, value in inputs.items() if key != name))
                        prior = groups.setdefault(held_fixed, [])
                        for prior_input, prior_expected, prior_actual in prior:
                            threshold = tol * max(1.0, abs(expected), abs(prior_expected))
                            if (inputs[name] != prior_input and abs(expected - prior_expected) > threshold
                                    and abs(actual - prior_actual) > threshold):
                                covered.add(name)
                                break
                        prior.append((inputs[name], expected, actual))
                point = {
                    "input_values": dict(inputs), "expected": expected, "actual": actual,
                    "abs_error": error if error is not None and math.isfinite(error) else None, "matched": matched,
                }
                if len(points) < 4:
                    points.append(point)
                if not matched and first_error is None:
                    first_error = {"key": check["key"], "formula": check["formula"], **point, "missing_variables": missing}
            total_points += check_total
            matched_points += check_matched
            results.append({
                **check,
                "status": "passed" if check_total and check_matched == check_total else "failed",
                "points_tested": check_total,
                "points_matched": check_matched,
                "consistency": round(check_matched / check_total, 4) if check_total else 0.0,
                "points": points,
            })
    except ExprError as exc:
        first_error = {"error": str(exc), "formula": current_formula}
    consistency = round(matched_points / total_points, 4) if total_points else 0.0
    status = "passed" if first_error is None and total_points and matched_points == total_points else "failed"
    result = {
        "mode": "metric_pointwise_recheck",
        "status": status,
        "method": "backend:sympy-restricted-parser",
        "samples_tested": len(probe_samples),
        "total_points": total_points,
        "matched_points": matched_points,
        "consistency": consistency,
        "param_coverage": {"covered": len(covered), "total": len(parameters),
                           "percent": round(len(covered) / len(parameters), 4) if parameters else 0.0},
        "checks": results,
    }
    if first_error:
        result["first_error"] = first_error
    if status != "passed":
        raise MathRecheckError("确定性重算不一致：" + json.dumps(first_error or result, ensure_ascii=False)[:500])
    return result
