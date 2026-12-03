"""定象坊 + 全屏画布云端验收暴露缺陷的回归用例。"""

from __future__ import annotations

import pytest

from app.labs.recognize import _attach_solution, build_problem
from app.workshop.ai_rule import FORBIDDEN_CODE, normalize_rule_payload


def solve(text: str, subject: str) -> dict:
    problem = build_problem(text, subject_hint=subject)
    _attach_solution(problem)
    return problem


def test_ds01_preorder_inorder_rebuild_postorder() -> None:
    problem = solve(
        "已知一棵二叉树的先序遍历序列为 A B D E C F G，中序遍历序列为 D B E A F C G，"
        "求该二叉树的后序遍历序列。",
        "algorithm",
    )
    assert problem["status"] == "ready"
    assert problem["model"]["ds_kind"] == "btree_ops"
    answer = problem["solution"]["answer"]
    assert "后序遍历序列" in answer
    assert "D, E, B, F, G, C, A" in answer


def test_co03_two_machine_speedup() -> None:
    problem = solve(
        "某程序包含 10^8 条指令，运行在主频为 2GHz、平均 CPI 为 2.5 的 CPU 上。"
        "若改进后主频提升至 2.5GHz 且平均 CPI 降为 2.0，求改进前后的 CPU 执行时间及加速比。",
        "computer_organization",
    )
    assert problem["status"] == "ready"
    answer = problem["solution"]["answer"]
    assert "0.125" in answer
    assert "0.08" in answer
    assert "1.5625" in answer


def test_instruction_count_power_and_scientific_notation() -> None:
    from app.labs.comp_org import _parse_instruction_count

    assert _parse_instruction_count("程序包含 10^8 条指令") == pytest.approx(1e8)
    assert _parse_instruction_count("程序包含 2×10^8 条指令") == pytest.approx(2e8)


def test_os01_nonpreemptive_sjf_not_deadlock() -> None:
    problem = solve(
        "有 4 个进程 P1,P2,P3,P4，到达时间分别为 0,1,2,3，服务时间分别为 8,4,9,5，"
        "采用非抢占式短作业优先（SJF）调度算法，求平均周转时间和平均带权周转时间。",
        "operating_system",
    )
    assert problem["status"] == "ready"
    assert problem["model"]["os_kind"] == "cpu_schedule"
    answer = problem["solution"]["answer"]
    assert "平均周转时间 = 14.25" in answer
    assert "2.3042" in answer


def test_os03_banker_parenthesized_matrices() -> None:
    problem = solve(
        "系统有 3 类资源 A,B,C，当前可用向量 Available=(3,3,2)。5 个进程 P0..P4 的 "
        "Max 分别为 (7,5,3),(3,2,2),(9,0,2),(2,2,2),(4,3,3)，"
        "Allocation 分别为 (0,1,0),(2,0,0),(3,0,2),(2,1,1),(0,0,2)。"
        "用银行家算法判断系统是否处于安全状态并给出一个安全序列。",
        "operating_system",
    )
    assert problem["status"] == "ready"
    assert problem["model"]["os_kind"] == "banker"
    assert "安全" in problem["solution"]["answer"]


def test_blk01_cache_missing_capacity_is_blocked() -> None:
    problem = solve("某计算机主存地址 32 位，块大小 64B，求 Cache 标记字段占多少位。",
                    "computer_organization")
    blocking = [item for item in problem["recognition"]["ambiguities"]
                if item["severity"] == "blocking" and not item.get("resolved")]
    assert problem["status"] == "needs_review"
    assert blocking
    assert not problem["solution"]["answer"]


def test_cn01_cidr_includes_dotted_mask() -> None:
    problem = solve(
        "给定 IPv4 地址块 192.168.10.0/24，需均匀划分为 4 个子网，"
        "求每个子网的子网掩码、网络地址、广播地址和可用主机数。",
        "computer_network",
    )
    answer = problem["solution"]["answer"]
    assert "255.255.255.192" in answer
    assert "62" in answer


def test_cn03_gbn_utilization_reads_send_time() -> None:
    problem = solve(
        "某信道采用后退 N 帧（GBN）协议，帧序号采用 4 位二进制编码，发送一帧耗时 1ms，"
        "往返传播时延 RTT 为 19ms，忽略确认帧发送时间。求最大发送窗口大小和最高信道利用率。",
        "computer_network",
    )
    assert problem["status"] == "ready"
    answer = problem["solution"]["answer"]
    assert "15" in answer
    assert "75%" in answer


def test_cn04_cwnd_timeline_after_timeout_round() -> None:
    problem = solve(
        "TCP 连接初始拥塞窗口 cwnd=1 MSS，慢开始门限 ssthresh=8 MSS。"
        "假设第 1 至第 6 轮次均正常收到确认，第 6 轮次后发生超时重传，"
        "求前 8 个轮次的 cwnd 变化过程。",
        "computer_network",
    )
    assert problem["status"] == "ready"
    answer = problem["solution"]["answer"]
    assert "1 → 2 → 4 → 8 → 9 → 10 → 1 → 2" in answer
    assert "ssthresh=5" in answer


def _rule(code: str) -> dict:
    return normalize_rule_payload({
        "code": code,
        "prompt": "测试规则",
        "title": "测试",
        "controls": [{"key": "x", "label": "x", "value": 1}],
        "presets": [{"label": "a", "params": {"x": 1}}, {"label": "b", "params": {"x": 2}}],
        "preferredView": "chart",
        "verificationNote": "x=1",
    })


def test_ai_rule_local_shadowed_name_is_rescued() -> None:
    payload = _rule(
        "function run({ params }) { const top = Number(params.x); const data = { top: top + 1 }; "
        "return { data, frames: [{ title: 't', summary: String(data.top) }] }; }"
    )
    assert "chartTop" in payload["code"]
    assert not FORBIDDEN_CODE.search(payload["code"])


@pytest.mark.parametrize("snippet", [
    "fetch('https://evil.example')",
    "eval('1+1')",
    "new Function('return 1')()",
    "Math.random()",
])
def test_ai_rule_rejects_external_capabilities(snippet: str) -> None:
    with pytest.raises(ValueError):
        _rule("function run({ params }) { const x = " + snippet + "; "
              "return { data: { x }, frames: [{ title: 't', summary: 's' }] }; }")
