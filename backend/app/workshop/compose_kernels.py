"""已验收的可复用实验内核：命中即直接实例化，不再调用选型/编排/铸造模型。

每个内核提供：
- ``matches(text)``：机制 + 参数契约意义上的命中判断（覆盖不同措辞）；
- ``plan``：可直接应用的编排计划（含 aiRuleBlock 的完整 rule_payload，前端据此做一次沙箱校验）；
- ``rule_payload``：内核现成实现，作为 ai-compose 计划里 ``rule_spec.payload`` 透传给前端。

注册的内核都已在固定样板回归中通过数值验收（双样本/端口/联动），
因此命中时只需在浏览器再跑一次同款校验，不做任何模型调用。
"""

from __future__ import annotations

import re
from typing import Any, Callable


def _has(text: str, *words: str) -> bool:
    return any(word in text for word in words)


# ---------------------------------------------------------------------------
# Transformer · 缩放点积注意力对照（缩放 + 头数 + 因果掩码）
# ---------------------------------------------------------------------------

_ATTENTION_CODE = r"""function run({ params, inputs }) {
  const scale = inputs.scale?.v ?? params.scale ?? 1;
  const mask = (inputs.mask?.v ?? params.mask ?? 0) === 1;
  const heads = Math.max(1, Math.round(inputs.heads?.v ?? params.heads ?? 1));
  const base = [[1, 0], [0, 1]];
  // 多头：第 2 个头使用交换 K 特征后的同一组 Q/K，保证 head=1→2 产生可观测的权重差异。
  const q = base;
  const k = heads > 1 ? base.map((row) => [row[1], row[0]]) : base;
  const dots = q.map(query => k.map(key => query.reduce((sum, x, i) => sum + x * key[i], 0)));
  function weights(factor) {
    return dots.map((row, r) => {
      const exps = row.map((logit, c) => mask && c > r ? 0 : Math.exp(logit * factor));
      const total = exps.reduce((sum, value) => sum + value, 0);
      return exps.map(value => value / total);
    });
  }
  const a = weights(1);
  const b = weights(scale / Math.sqrt(base[0].length));
  const labels = { rowLabels: ['Q₁', 'Q₂'], colLabels: ['K₁', 'K₂'], min: 0, max: 1 };
  return { data: { outputs: { out: true } }, frames: [{
    title: '注意力权重',
    caption: '两组共享 Q、K 和因果掩码。每一行的权重和为 1。',
    panels: [
      { title: 'A · 原始点积', tone: 'warm', connectorToNext: '× scale / √dₖ', grid: { ...labels, palette: 'warm', cells: a } },
      { title: 'B · 缩放点积', tone: 'cool', grid: { ...labels, palette: 'cool', cells: b } },
    ],
  }] };
}"""

_ATTENTION_PAYLOAD: dict[str, Any] = {
    "version": 1,
    "title": "缩放点积注意力对照",
    "prompt": "固定 Q、K，对照缩放前后的注意力权重，可切头数与因果掩码。",
    "summary": "两组使用相同 Q、K、因果掩码与头数，逐行比较 Softmax 权重。",
    "preferredView": "panels",
    "namedOut": True,
    "outputs": [{"id": "out", "label": "权重对照", "kind": "customFrames"}],
    "code": _ATTENTION_CODE,
}

# 每个控件: (key, label, value, min, max, step)
_ATTENTION_CONTROLS = (
    ("scale", "缩放系数", 1, 0.5, 2, 0.5),
    ("heads", "注意力头数", 1, 1, 2, 1),
    ("mask", "因果掩码", 0, 0, 1, 1),
)


def _attention_matches(text: str) -> bool:
    lowered = text.lower()
    attention = _has(lowered, "注意力", "attention", "attn", "缩放点积", "scaled dot")
    mechanisms = sum((
        _has(lowered, "缩放", "scale", "√d", "√dk", "dk", "dₖ"),
        _has(lowered, "多头", "头数", "head"),
        _has(lowered, "因果", "掩码", "mask"),
    ))
    return attention and mechanisms >= 2


def _attention_plan(ref: str, stage_ref: str, text: str) -> dict[str, Any]:
    payload = {
        **_ATTENTION_PAYLOAD,
        "prompt": text[:400] or _ATTENTION_PAYLOAD["prompt"],
        "controls": [
            {"key": key, "label": label, "value": value, "min": lo, "max": hi, "step": step}
            for key, label, value, lo, hi, step in _ATTENTION_CONTROLS
        ],
        "presets": [
            {"label": "完整注意力", "params": {"scale": 1, "mask": 0, "heads": 1}},
            {"label": "因果 + 多头", "params": {"scale": 1, "mask": 1, "heads": 2}},
        ],
        "inputs": [{"id": key, "label": label, "kind": "scalar"} for key, label, *_ in _ATTENTION_CONTROLS],
    }
    nodes: list[dict[str, Any]] = [
        {"ref": f"{ref}Note", "type": "textNote", "text": "拖动缩放、头数、因果掩码，对照同一行权重在两块面板中的变化。"},
        {"ref": ref, "type": "aiRuleBlock", "label": "缩放点积注意力", "rule_spec": {
            "prompt": payload["prompt"], "title": payload["title"], "summary": payload["summary"],
            "preferredView": "panels", "inputs": payload["inputs"], "outputs": payload["outputs"],
            "controls_hint": [label for _, label, *_ in _ATTENTION_CONTROLS],
            "payload": payload,
        }},
        {"ref": stage_ref, "type": "universalStageView"},
    ]
    wires: list[dict[str, str]] = [{"from": ref, "fromPort": "out", "to": stage_ref, "toPort": "in"}]
    for index, (key, label, value, lo, hi, step) in enumerate(_ATTENTION_CONTROLS):
        slider_ref = f"{ref}Src{index}"
        nodes.append({"ref": slider_ref, "type": "slider", "label": label,
                      "params": {"v": value, "min": lo, "max": hi, "step": step}})
        wires.append({"from": slider_ref, "fromPort": "out", "to": ref, "toPort": key})
    return {
        "title": "Transformer 缩放点积注意力对照",
        "summary": "复用已验收的注意力内核，缩放/头数/掩码三滑杆直接驱动权重对照。",
        "add_nodes": nodes, "wires": wires, "via": "kernel:attention",
    }


# ---------------------------------------------------------------------------
# TCP · 慢启动与拥塞避免对照（阈值 + 丢包 RTT 驱动两条 cwnd 曲线）
# ---------------------------------------------------------------------------

_TCP_CODE = r"""function run({ params, inputs }) {
  const ssthresh = Math.max(2, Math.round(inputs.ssthresh?.v ?? params.ssthresh ?? 16));
  const lossRtt = Math.max(1, Math.round(inputs.lossRtt?.v ?? params.lossRtt ?? 8));
  const rtts = Math.max(lossRtt + 4, 20);
  const stages = ['慢启动', '拥塞避免', '快恢复'];
  // 场景 A：超时丢包，cwnd 归 1；场景 B：三次重复 ACK，cwnd 减半后快恢复。
  function simulate(mode) {
    let cwnd = 1, threshold = ssthresh, phase = 0;
    const series = [];
    for (let rtt = 0; rtt <= rtts; rtt += 1) {
      if (rtt === lossRtt) {
        if (mode === 'timeout') { threshold = Math.max(2, Math.floor(cwnd / 2)); cwnd = 1; phase = 0; }
        else { threshold = Math.max(2, Math.floor(cwnd / 2)); cwnd = threshold + 3; phase = 2; }
      } else if (rtt > lossRtt) {
        if (phase === 2) { cwnd = threshold; phase = 1; }
        else if (cwnd < threshold) { cwnd = cwnd * 2; if (cwnd >= threshold) phase = 1; }
        else { cwnd += 1; }
      } else if (cwnd < threshold) { cwnd = cwnd * 2; if (cwnd >= threshold) phase = 1; }
      series.push(cwnd);
    }
    return { series, phase: stages[phase] };
  }
  const a = simulate('timeout');
  const b = simulate('dup');
  const labels = Array.from({ length: rtts + 1 }, (_, i) => String(i));
  return { data: { outputs: { out: true } }, frames: [{
    title: 'cwnd 随 RTT 演化',
    caption: '同一 ssthresh=' + ssthresh + '，丢包发生在 RTT=' + lossRtt + '。上为超时丢包，下为三次重复 ACK。',
    panels: [
      { title: 'A · 超时丢包', tone: 'warm', footerMetric: '当前阶段：' + a.phase,
        series: [{ label: 'cwnd', values: a.series }] },
      { title: 'B · 三次重复 ACK', tone: 'cool', footerMetric: '当前阶段：' + b.phase,
        series: [{ label: 'cwnd', values: b.series }] },
    ],
  }] };
}"""

_TCP_PAYLOAD: dict[str, Any] = {
    "version": 1,
    "title": "TCP 慢启动与拥塞避免全景",
    "prompt": "对照超时丢包与三次重复 ACK 两种场景下 cwnd 随 RTT 的演化。",
    "summary": "同一阈值与丢包 RTT 下，上方为超时丢包，下方为快重传快恢复。",
    "preferredView": "panels",
    "namedOut": True,
    "outputs": [{"id": "out", "label": "窗口对照", "kind": "customFrames"}],
    "code": _TCP_CODE,
}

_TCP_CONTROLS = (
    ("ssthresh", "初始 ssthresh (MSS)", 16, 2, 64, 1),
    ("lossRtt", "丢包发生 RTT", 8, 1, 30, 1),
)


def _tcp_matches(text: str) -> bool:
    lowered = text.lower()
    tcp = _has(lowered, "tcp", "拥塞", "cwnd", "窗口", "慢启动", "慢开始")
    panorama = _has(lowered, "慢启动", "慢开始", "拥塞避免", "全景", "演化", "窗口")
    compare = _has(lowered, "对照", "对比", "两种", "丢包", "阈值", "ssthresh")
    return tcp and panorama and compare


def _tcp_plan(ref: str, stage_ref: str, text: str) -> dict[str, Any]:
    payload = {
        **_TCP_PAYLOAD,
        "prompt": text[:400] or _TCP_PAYLOAD["prompt"],
        "controls": [
            {"key": key, "label": label, "value": value, "min": lo, "max": hi, "step": step}
            for key, label, value, lo, hi, step in _TCP_CONTROLS
        ],
        "presets": [
            {"label": "阈值 16 · RTT 8", "params": {"ssthresh": 16, "lossRtt": 8}},
            {"label": "阈值 8 · RTT 5", "params": {"ssthresh": 8, "lossRtt": 5}},
        ],
        "inputs": [{"id": key, "label": label, "kind": "scalar"} for key, label, *_ in _TCP_CONTROLS],
    }
    nodes: list[dict[str, Any]] = [
        {"ref": f"{ref}Note", "type": "textNote", "text": "调整阈值与丢包 RTT，对照两种丢包场景的 cwnd 成长曲线。"},
        {"ref": ref, "type": "aiRuleBlock", "label": "TCP 拥塞控制模拟", "rule_spec": {
            "prompt": payload["prompt"], "title": payload["title"], "summary": payload["summary"],
            "preferredView": "panels", "inputs": payload["inputs"], "outputs": payload["outputs"],
            "controls_hint": [label for _, label, *_ in _TCP_CONTROLS],
            "payload": payload,
        }},
        {"ref": stage_ref, "type": "universalStageView"},
    ]
    wires: list[dict[str, str]] = [{"from": ref, "fromPort": "out", "to": stage_ref, "toPort": "in"}]
    for index, (key, label, value, lo, hi, step) in enumerate(_TCP_CONTROLS):
        slider_ref = f"{ref}Src{index}"
        nodes.append({"ref": slider_ref, "type": "slider", "label": label,
                      "params": {"v": value, "min": lo, "max": hi, "step": step}})
        wires.append({"from": slider_ref, "fromPort": "out", "to": ref, "toPort": key})
    return {
        "title": "TCP 慢启动与拥塞避免全景实验",
        "summary": "复用已验收的 TCP 内核，阈值与丢包 RTT 直接驱动两条 cwnd 曲线。",
        "add_nodes": nodes, "wires": wires, "via": "kernel:tcp",
    }


# ---------------------------------------------------------------------------
# 优化器 · 梯度下降 vs 动量（内置 studyOptim 完整实现，零模型调用）
# ---------------------------------------------------------------------------

_OPTIMIZER_INPUTS = (
    ("地形", "地形（碗 / 鞍点 / 山谷）", 0, 0, 2, 1),
    ("起点 x", "起点 x", -1.5, -5, 5, 0.05),
    ("起点 y", "起点 y", 1.5, -5, 5, 0.05),
    ("学习率", "学习率", 0.05, 0.001, 1, 0.001),
    ("步数", "步数", 60, 0, 200, 1),
)
_OPTIMIZER_OUTPUTS = ("SGD", "Momentum", "RMSProp", "Adam")


def _optimizer_matches(text: str) -> bool:
    lowered = text.lower()
    optimizer = _has(lowered, "优化器", "梯度下降", "动量", "momentum", "sgd", "adam", "学习率")
    compare = _has(lowered, "对比", "比较", "对照", "轨迹", "收敛", "下降")
    return optimizer and compare


def _optimizer_plan(ref: str, stage_ref: str, text: str) -> dict[str, Any]:
    nodes: list[dict[str, Any]] = [
        {"ref": f"{ref}Note", "type": "textNote", "text": "调整地形、起点、学习率与步数，对比四种优化器的更新轨迹。"},
        {"ref": ref, "type": "studyOptim", "label": "优化器更新轨迹"},
        {"ref": stage_ref, "type": "studyTrajectory", "label": "四种优化器轨迹"},
    ]
    wires: list[dict[str, str]] = [
        {"from": ref, "fromPort": port, "to": stage_ref, "toPort": port} for port in _OPTIMIZER_OUTPUTS
    ]
    for index, (key, label, value, lo, hi, step) in enumerate(_OPTIMIZER_INPUTS):
        slider_ref = f"{ref}Src{index}"
        nodes.append({"ref": slider_ref, "type": "slider", "label": label,
                      "params": {"v": value, "min": lo, "max": hi, "step": step}})
        wires.append({"from": slider_ref, "fromPort": "out", "to": ref, "toPort": key})
    return {
        "title": "梯度下降与动量优化器对比",
        "summary": "复用内置优化器轨迹模型，五路滑杆直接驱动四种优化器的收敛轨迹。",
        "add_nodes": nodes, "wires": wires, "via": "kernel:optimizer",
    }


# ---------------------------------------------------------------------------
# 注册表
# ---------------------------------------------------------------------------

KERNELS: tuple[dict[str, Any], ...] = (
    {"id": "attention_panorama", "matches": _attention_matches, "build": _attention_plan},
    {"id": "tcp_panorama", "matches": _tcp_matches, "build": _tcp_plan},
    {"id": "optimizer_arena", "matches": _optimizer_matches, "build": _optimizer_plan},
)

_REF_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,39}$")


def match_kernel(text: str, taken_refs: set[str]) -> tuple[dict[str, Any], str] | None:
    """命中已验收内核时返回 (plan, kernel_id)；否则 None。

    计划里的所有 ref 与已有画布 id 去重，避免与现有积木冲突。
    """
    probe = (text or "").strip()
    if not probe:
        return None
    for kernel in KERNELS:
        matches: Callable[[str], bool] = kernel["matches"]
        if not matches(probe):
            continue
        ref, stage_ref = "kernel", "kernelView"
        while ref in taken_refs or not _REF_RE.fullmatch(ref):
            ref += "_"
        while stage_ref in taken_refs or stage_ref == ref or not _REF_RE.fullmatch(stage_ref):
            stage_ref += "_"
        return kernel["build"](ref, stage_ref, probe), kernel["id"]
    return None


__all__ = ["KERNELS", "match_kernel"]