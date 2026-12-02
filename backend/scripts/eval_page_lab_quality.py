"""多学科 page_lab 质量回归评测脚本。

运行方式：
    cd backend && py -3.11 scripts/eval_page_lab_quality.py

自动评估指标：
- 配方路由命中率（Recipe Hit Rate）
- ViewAST + 沙箱校验首次通过率（First-Pass Rate）
- 越界率均值（Out-of-Bounds Ratio）
- 文字重叠率（Text Overlap Rate）
- 平均单页生成与校验耗时（Avg Duration ms）
"""

from __future__ import annotations

import json
from pathlib import Path
import sys
from time import perf_counter

BACKEND_ROOT = Path(__file__).resolve().parents[1]
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))

from app.ppt_ai.lab_recipes import build_recipe_skeleton_lab, route_page_recipe
from app.ppt_ai.math_recheck import run_deterministic_recheck
from app.ppt_ai.page_lab import validate_lab

EVAL_DATASET = [
    # 线性代数
    {"id": "la_01", "discipline": "linear_algebra", "page_no": 1, "page_title": "用空间视角理解矩阵运算", "page_text": "矩阵作用在向量上代表线性变换，例如 A = [[1, 1], [0, 1]]，det(A) = ad - bc。"},
    {"id": "la_02", "discipline": "linear_algebra", "page_no": 2, "page_title": "特征值与特征向量", "page_text": "满足 Ax = λx 的非零向量方向在变换下保持不变，矩阵 A = [[2, 1], [1, 2]]。"},
    {"id": "la_03", "discipline": "linear_algebra", "page_no": 3, "page_title": "奇异值分解 SVD", "page_text": "任意矩阵可分解为 A = U Σ V^T，几何上是旋转、缩放、再旋转三步。"},
    # 概率统计
    {"id": "prob_01", "discipline": "probability", "page_no": 1, "page_title": "正态分布与高斯曲线", "page_text": "随机变量 X ~ N(1.2, 0.8^2)，标准差控制分布宽窄，计算置信区间概率密度。"},
    {"id": "prob_02", "discipline": "probability", "page_no": 2, "page_title": "标准正态与中心极限定理", "page_text": "均值 μ = 0, 标准差 σ = 1，68-95-99.7 经验法则。"},
    # 微积分
    {"id": "calc_01", "discipline": "calculus", "page_no": 1, "page_title": "定积分的几何意义", "page_text": "曲边梯形面积可用定积分 ∫ f(x) dx 表示，结合切线导数理解牛顿莱布尼茨公式。"},
    {"id": "calc_02", "discipline": "calculus", "page_no": 2, "page_title": "导数与瞬时变化率", "page_text": "函数曲线在一点的切线斜率即导数 f'(x) = lim Δy/Δx。"},
    # 常微分方程
    {"id": "ode_01", "discipline": "ode", "page_no": 1, "page_title": "二阶常微分方程阻尼振子", "page_text": "x'' + 2ζω0 x' + ω0^2 x = 0，阻尼比 ζ = 0.2，固有频率 ω0 = 2.5，分析欠阻尼与临界阻尼。"},
    {"id": "ode_02", "discipline": "ode", "page_no": 2, "page_title": "机械共振与过阻尼响应", "page_text": "当阻尼系数 ζ > 1 时系统进入过阻尼状态，无振荡回归平衡。"},
    # 算法与数据结构
    {"id": "algo_01", "discipline": "algorithms", "page_no": 1, "page_title": "冒泡排序算法演示", "page_text": "对数组 [42, 15, 68, 23, 9, 51] 逐趟比较相邻元素交换，时间复杂度 O(n^2)。"},
    {"id": "algo_02", "discipline": "algorithms", "page_no": 2, "page_title": "最小生成树 Kruskal 算法", "page_text": "在加权无向图 G=(V,E) 中按边权从小到大选边，用并查集避免成环。"},
    # 物理
    {"id": "phys_01", "discipline": "physics", "page_no": 1, "page_title": "斜抛运动与水平射程", "page_text": "初速度 v0 = 25，发射角 θ = 45，忽略空气阻力分析抛物线轨迹与最大高度。"},
    # 电路
    {"id": "cir_01", "discipline": "circuit", "page_no": 1, "page_title": "一阶 RC 电路充放电过程", "page_text": "串联电阻 R = 5 与电容 C = 1.2，电源电压 V0 = 12，时间常数 τ = RC。"},
    # 深度学习
    {"id": "dl_01", "discipline": "deep_learning", "page_no": 1, "page_title": "Transformer 注意力与 Softmax", "page_text": "缩放点积注意力通过温度 τ = 0.8 对 logits 进行 Softmax 归一化得到权重。"},
]


def run_eval() -> dict:
    total = len(EVAL_DATASET)
    hits = 0
    passed = 0
    oob_ratios: list[float] = []
    overlap_pages = 0
    durations_ms: list[float] = []
    details = []

    for case in EVAL_DATASET:
        t0 = perf_counter()
        decision = route_page_recipe(case)
        hit = decision.recipe is not None
        if hit:
            hits += 1
        ok_flag = False
        err_msg = ""
        oob = 0.0
        overlaps = 0
        if decision.recipe is not None:
            try:
                skel = build_recipe_skeleton_lab(decision.recipe, case, decision.slots)
                telemetry: dict = {}
                lab = validate_lab(skel, telemetry=telemetry)
                probes = list(lab.pop("_probe_samples", []))
                if lab.get("math_checks"):
                    run_deterministic_recheck(lab["math_checks"], probes)
                oob = float(telemetry.get("out_of_bounds_ratio") or 0.0)
                overlaps = int(telemetry.get("text_overlap_count") or 0)
                oob_ratios.append(oob)
                if overlaps > 0:
                    overlap_pages += 1
                ok_flag = True
                passed += 1
            except Exception as exc:  # noqa: BLE001
                err_msg = str(exc)
        elapsed_ms = round((perf_counter() - t0) * 1000, 1)
        durations_ms.append(elapsed_ms)
        details.append(
            {
                "id": case["id"],
                "recipe": decision.recipe.id if decision.recipe else None,
                "data_origin": decision.slots.get("data_origin"),
                "passed": ok_flag,
                "out_of_bounds_ratio": oob,
                "text_overlap_count": overlaps,
                "duration_ms": elapsed_ms,
                **({"error": err_msg} if err_msg else {}),
            }
        )

    return {
        "total_cases": total,
        "recipe_hit_rate": round(hits / max(1, total), 4),
        "first_pass_rate": round(passed / max(1, hits), 4),
        "avg_out_of_bounds_ratio": round(sum(oob_ratios) / max(1, len(oob_ratios)), 4),
        "text_overlap_page_rate": round(overlap_pages / max(1, passed), 4),
        "avg_duration_ms": round(sum(durations_ms) / max(1, len(durations_ms)), 1),
        "details": details,
    }


if __name__ == "__main__":
    summary = run_eval()
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    if summary["first_pass_rate"] < 1.0 or summary["avg_out_of_bounds_ratio"] > 0.05:
        sys.exit(1)
