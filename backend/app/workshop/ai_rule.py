"""AI 智能计算方块的受限结构化生成：复用现有主力文本模型配置。"""

from __future__ import annotations

import json
import math
import re
import time
from typing import Any

from pydantic import ValidationError

from ..ppt_ai.client import HttpxTransport
from ..settings import get_settings
from ..structured_llm import JsonObject, complete_json
from . import person_boat
from .compose_kernels import match_kernel

AI_RULE_VERSION = 1
MAX_CODE = 24000
MAX_CONTROLS = 8
MAX_PRESETS = 4
KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,39}$")
#: 静态拦截真正的外联/异步/动态执行能力；window/document/top/parent/self/globalThis
#: 等影子全局由 Worker 沙箱在运行时以 deny Proxy 拦截（允许作为局部变量名）。
FORBIDDEN_CODE = re.compile(
    r"\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|importScripts|indexedDB|BroadcastChannel|"
    r"localStorage|sessionStorage|postMessage|eval|async|await|Worker|SharedWorker|MessageChannel|"
    r"MessagePort|WebTransport|caches)\b|Math\.random|import\s*\(|new\s+Function\s*\("
)
#: 模型偶尔把这些“沙箱影子全局名”当作局部变量（如栈顶 top、并查集 parent）。
#: 仅当代码显式声明同名局部变量时重命名为安全别名，语义不变，也不放开沙箱能力。
_LOCAL_RESERVED_ALIASES = {
    "top": "chartTop", "parent": "ufParent", "self": "ruleSelf",
    "window": "ruleWindow", "document": "ruleDocument", "globalThis": "ruleGlobal",
    "performance": "rulePerformance", "crypto": "ruleCrypto", "Date": "ruleDate",
    "Worker": "ruleWorker", "caches": "ruleCaches",
}


def _rescue_shadowed_locals(code: str) -> str:
    for name, alias in _LOCAL_RESERVED_ALIASES.items():
        declared = re.search(
            rf"(?:\b(?:const|let|var)\s+{re.escape(name)}\b|\bfunction\s+{re.escape(name)}\b|"
            rf"(?<![\w$.]){re.escape(name)}\s*=(?!=))",
            code,
        )
        if not declared:
            continue
        # 跳过属性访问（x.top）与字符串键（'top'），避免破坏对象结构。
        code = re.sub(
            rf"(?<![\w$.'\"]){re.escape(name)}(?![\w$'\"])(?!\s*:)",
            alias, code,
        )
    return code

VIEWS = {"auto", "shapes", "grid", "chart", "graph", "timeline", "table", "panels"}
MAX_CUSTOM_PORTS = 6
ALLOWED_INPUT_KINDS = {
    "scalar", "series", "matrix2", "body", "function", "function2d", "vectorFunction2d",
    "tensor2d", "dataset2d", "field2d", "algoData", "customFrames",
    "lab408Data", "physicsData", "calculusData", "businessData",
}
ALLOWED_OUTPUT_KINDS = {"scalar", "series", "customFrames"}


class AiRuleUnavailable(RuntimeError):
    """模型未配置或生成结果不可用。"""


def _text(value: Any, limit: int) -> str:
    return value.strip()[:limit] if isinstance(value, str) else ""


def _number(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    number = float(value)
    return number if math.isfinite(number) else None


def _control(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    key = _text(raw.get("key"), 40)
    label = _text(raw.get("label"), 40)
    if not KEY_RE.fullmatch(key) or not label:
        return None
    options: list[dict[str, Any]] = []
    seen: set[float] = set()
    for item in raw.get("options") or []:
        if not isinstance(item, dict):
            continue
        value = _number(item.get("value"))
        option_label = _text(item.get("label"), 32)
        if value is None or not option_label or value in seen:
            continue
        seen.add(value)
        options.append({"value": value, "label": option_label})
        if len(options) >= 10:
            break
    minimum = _number(raw.get("min"))
    maximum = _number(raw.get("max"))
    if minimum is not None and maximum is not None and not minimum < maximum:
        minimum = maximum = None
    step = _number(raw.get("step"))
    current = _number(raw.get("value"))
    if current is None:
        current = options[0]["value"] if options else (minimum if minimum is not None else 0)
    if options:
        if not any(abs(current - option["value"]) < 1e-12 for option in options):
            current = options[0]["value"]
    else:
        current = max(minimum if minimum is not None else -1e6, min(maximum if maximum is not None else 1e6, current))
    result: dict[str, Any] = {"key": key, "label": label, "value": current}
    if minimum is not None:
        result["min"] = minimum
    if maximum is not None:
        result["max"] = maximum
    if step is not None and step > 0:
        result["step"] = step
    if options:
        result["options"] = options
    return result


def _assertions(raw: Any) -> list[dict[str, Any]]:
    """可选轻断言：只保留描述、参数快照与四则表达式，不执行复杂测试。"""
    items: list[dict[str, Any]] = []
    for item in raw[:6] if isinstance(raw, list) else []:
        if not isinstance(item, dict):
            continue
        desc = _text(item.get("desc"), 120)
        if not desc:
            continue
        entry: dict[str, Any] = {"desc": desc}
        params = item.get("params")
        if isinstance(params, dict):
            numeric = {
                key: number for key, value in params.items()
                if isinstance(key, str) and KEY_RE.fullmatch(key) and (number := _number(value)) is not None
            }
            if numeric:
                entry["params"] = numeric
        expr = _text(item.get("expr"), 200)
        if expr:
            entry["expr"] = expr
        expect = _number(item.get("expect"))
        if expect is not None:
            entry["expect"] = expect
        items.append(entry)
    return items


def normalize_rule_payload(raw: Any, fallback_prompt: str = "") -> dict[str, Any]:
    """把模型 JSON 收敛为前端 AiRuleBlockPayload；非法时抛 ValueError。"""

    if not isinstance(raw, dict):
        raise ValueError("必须返回 JSON 对象")
    code = raw.get("code") if isinstance(raw.get("code"), str) else ""
    if not re.search(r"function\s+run\s*\(", code):
        raise ValueError("code 必须包含 function run({ text, params, upstream, rand })")
    code = _rescue_shadowed_locals(code)
    if len(code) > MAX_CODE:
        raise ValueError(f"code 超过 {MAX_CODE} 字")
    forbidden = FORBIDDEN_CODE.search(code)
    if forbidden:
        raise ValueError(f"code 包含被禁止的标识符或语法：{forbidden.group().strip()}，请改用其他写法")
    controls: list[dict[str, Any]] = []
    for raw_control in (raw.get("controls") or []):
        control = _control(raw_control)
        if control is not None:
            controls.append(control)
        if len(controls) >= MAX_CONTROLS:
            break
    allowed = {item["key"] for item in controls}
    presets: list[dict[str, Any]] = []
    for item in (raw.get("presets") or [])[:MAX_PRESETS]:
        if not isinstance(item, dict):
            continue
        label = _text(item.get("label") or item.get("name") or item.get("title"), 24)
        if not label:
            continue
        params: dict[str, float] = {}
        raw_params = item.get("params")
        for key, number in (raw_params.items() if isinstance(raw_params, dict) else ()):
            value = _number(number)
            if isinstance(key, str) and key in allowed and value is not None:
                params[key] = value
        text = _text(item.get("text"), 4000)
        if not params and not text:
            continue
        preset: dict[str, Any] = {"label": label, "params": params}
        if text:
            preset["text"] = text
        presets.append(preset)
    preferred = raw.get("preferredView")
    if preferred not in VIEWS:
        preferred = "auto"
    prompt = _text(raw.get("prompt"), 2000) or _text(fallback_prompt, 2000)
    title = _text(raw.get("title"), 60) or _text(prompt, 40) or "AI 计算方块"
    result: dict[str, Any] = {
        "version": AI_RULE_VERSION,
        "prompt": prompt,
        "title": title,
        "summary": _text(raw.get("summary"), 300),
        "controls": controls,
        "presets": presets,
        "preferredView": preferred,
        "code": code,
    }
    for key, limit in (("textLabel", 80), ("defaultText", 4000), ("verificationNote", 300)):
        value = _text(raw.get(key), limit)
        if value:
            result[key] = value
    assertions = _assertions(raw.get("assertions"))
    if assertions:
        result["assertions"] = assertions
    # 可选自定义多输入端口声明（最多 6 个）
    raw_inputs = raw.get("inputs")
    if isinstance(raw_inputs, list):
        custom_inputs: list[dict[str, Any]] = []
        seen_in: set[str] = set()
        for item in raw_inputs:
            if not isinstance(item, dict):
                continue
            pid = _text(item.get("id"), 40)
            label = _text(item.get("label"), 32)
            if not KEY_RE.fullmatch(pid) or not label or pid in seen_in:
                continue
            seen_in.add(pid)
            port_obj: dict[str, Any] = {"id": pid, "label": label}
            kind = item.get("kind")
            if isinstance(kind, str) and kind in ALLOWED_INPUT_KINDS:
                port_obj["kind"] = kind
            custom_inputs.append(port_obj)
            if len(custom_inputs) >= MAX_CUSTOM_PORTS:
                break
        if custom_inputs:
            result["inputs"] = custom_inputs
    # 可选自定义多输出端口声明（最多 6 个）
    raw_outputs = raw.get("outputs")
    if isinstance(raw_outputs, list):
        custom_outputs: list[dict[str, Any]] = []
        seen_out: set[str] = set()
        for item in raw_outputs:
            if not isinstance(item, dict):
                continue
            pid = _text(item.get("id"), 40)
            label = _text(item.get("label"), 32)
            kind = item.get("kind")
            if not KEY_RE.fullmatch(pid) or not label or pid in seen_out or kind not in ALLOWED_OUTPUT_KINDS:
                continue
            seen_out.add(pid)
            custom_outputs.append({"id": pid, "label": label, "kind": kind})
            if len(custom_outputs) >= MAX_CUSTOM_PORTS:
                break
        if custom_outputs:
            result["outputs"] = custom_outputs
            if raw.get("namedOut") is True:
                result["namedOut"] = True
    return result


SYSTEM_PROMPT = """你是定象坊的 AI 规则方块生成器。只输出一个 JSON 对象，不输出 Markdown 或解释。
字段：version=1、prompt、title、summary、textLabel(可选)、defaultText(可选)、controls、presets、inputs(可选)、outputs(可选)、preferredView、code、verificationNote。
要求：
1. code 必须是字符串，内容为同步纯函数 function run({ text, params, upstream, inputs, rand }) { ... return { data, frames }; }。
2. 禁止 DOM、网络、定时器、localStorage、eval、new Function、import、require、async/await；只能使用普通 JavaScript、Number、String、Math 等纯计算能力。
   规则按完整单词扫描 code，变量名、属性名、注释和字符串也会匹配。避免使用 parent、top、self、window、document、globalThis、Date、performance 等保留名称。并查集用 ufParent 或 leader，树的前驱用 predecessor，堆顶用 heapHead。
3. frames 为 2–20 帧数组，每帧至少包含中文 title 和 summary。显示字段包括：
   - shapes: { viewBox: [400,240], items: [...] }，最多 160 个 2D 图元，适合力学、几何、电路。图元 kind 和坐标：circle(cx,cy,r)、rect(x,y,w,h,rx?)、line/arrow(x1,y1,x2,y2)、polygon(points:[[x,y],...])、text(x,y,text,size?,anchor?)。可用 fill、stroke、strokeWidth、opacity 和 label。
   - grid: { cells: number[][], min?, max?, rowLabels?, colLabels?, palette?: 'heat'|'diverging'|'binary', showValues?, activeCell?: [row,col] }，最大 32×32，行列从 0 开始，适合迷宫、动态规划、卷积、生命游戏。
   - graph: { nodes:[{id,label,x,y,active?,selected?,color?}], edges:[{from,to,label?,active?,selected?,dashed?,color?}] }，坐标按 0–100；其中 active 表示当前正在考察的节点/边（橙色），selected 表示已选入生成树或最终路径的累计节点/边（翠绿色），dashed 表示成环/舍弃边（虚线）。对于最小生成树、最短路、搜索路径类流程，每一步都要累计标记所有已选边 selected:true，并在最后一帧集中高亮完整路径/生成树；series: [{label,values:number[]}]；timeline: [{label,segments:[{label,start,end}]}]；columns 与 rows 用于表格。
4. controls 为 1–6 个参数，每项含 key、label、value；数值型可带 min/max/step，离散型带 options。
5. presets 为 2–3 组教学情景，每项必须含 label（不要用 name），params 的 key 必须来自 controls；可带 text。
6. preferredView 只能是 auto/shapes/grid/chart/graph/timeline/table/panels。明确要求同源 A/B 或机制探究时可选 panels，至少一帧含两块可渲染面板，实时对照允许只返回一帧。
   - frames[i].panels: [{title, subtitle?, footerMetric?, tone?, connectorToNext?, grid 或 series}]。tone 为 neutral/warm/cool/accent，热图额外支持 warm/cool 色板。图注用帧的 caption。
   - 每帧最多 3 块；每块热图最多 16×16，折线最多 6 条、每条最多 200 点；整次执行的面板和图注预算 256 KiB。title/subtitle/footerMetric/connectorToNext/caption 分别限 48/64/48/24/160 字符。
   - A/B 从同一组输入和单位出发，改变的实验条件要写清楚。滑杆必须改变面板真实数值。不要用动态标题或文案代替计算。
7. verificationNote 写一条可手算核对的具体算例。
8. 只做确定性计算。随机模拟使用 rand()，可提供整数 seed 控件。禁止 Math.random、当前时间或外部数据。
9. upstream_hints 提供参考数据的端口、类型和字段。当它非空时优先读取 upstream[0] 或 inputs.<portId>，按 kind 及字段计算，并在未连线或数据暂不可用时回退到示例或参数。把核心有限标量写入 data.value，供下游数值端口使用。
10. 如果提供 port_contract，严格保留 inputs 与 outputs 的 id 和 kind，使用 inputs[id] 读取对应输入（标量为 .v，矩阵为 a/b/c/d，函数可使用 samples），缺线时使用参数默认值。逐个写入 data.outputs[id]，首个标量同时写入 data.value。preferredView 与 controls_hint 是视图和控件建议。
11. 多输入/多输出扩展（当任务涉及多路子系统汇聚或分流时使用，最多 6 路）：
   - inputs: [{ id, label, kind? }]，id 为英文标识符（如 supply/demand/policy），代码中通过 inputs[id] 读取对应端口值（如 inputs.supply?.v），无连线时回退默认值。
   - outputs: [{ id, label, kind: 'scalar'|'series'|'customFrames' }]。data.outputs[id] 对 scalar 写有限数字，对 series 写最多 100 个等间隔采样的有限数字，对 customFrames 写 true。完整的可视化帧只放在最外层 frames，不在 data 或 data.outputs 中复制。
   - data 序列化长度必须小于 24000 字符，否则沙箱会丢弃整个 data。计算可用更密的内部步长，但只输出采样结果；不要在其他 data 字段重复曲线数组。默认值、预设与模拟上游输入都必须满足此限制。
12. 微调已有规则：当输入上下文中的 current_payload 非空时，你正在根据用户的新要求修改已有积木。必须切实改动 code 中的计算与帧渲染逻辑以满足新的 prompt 需求（例如新增最终汇总帧、累计高亮完整路径、增加控件或视图字段），绝不能只改 summary/title 而原样照搬旧 code！
13. 教学视觉规范（必须遵守）：
   - 统一米白纸感教学色板：主色靛蓝 #2B5B84、强调暖橙 #D96B43、成功翠绿 #2E8B57、警示砖红 #C0392B、深墨文字 #0F172A、辅助灰 #6B7280。禁止高饱和荧光纯红、纯绿、纯蓝。
   - shapes 固定 viewBox [440,240]，四周保留 20px 安全边距；图层顺序为：背景辅助网格/参考线 → 物理或几何主体 → 矢量箭头与标注 → 右上角简洁数值 HUD。严禁文字重叠、压线或超出安全边距。
   - chart 必须给出坐标轴名称与单位、关键特征点或参考线（极值点、阈值线、等当点等），并用 series.label 写清“物理量 / 单位”。除真值表、迭代步骤表演示外，禁止只返回一个纯 table 作为默认主视图。
   - 演化/仿真/步骤类动画（shapes、grid、graph、timeline）：首帧清晰展示初始态，中间帧平滑演化并高亮当前关键状态，末帧给出结论摘要；每帧 summary 必须包含实时计算数值，帧标题不能全部相同。至少提供 8 帧。
   - 实时公式/曲线/数据计算类（正态密度、信道容量、NPV、敏感性计算器）允许 1 帧实时响应，但必须有 2–4 组有教学意义的情景预设。
14. presets 必须提供 2–4 组有教学意义的典型场景，params 只能使用 controls 的 key 且落在量程内；controls 每个参数都必须在 code 中被真实使用，禁止出现拖动后画面毫无变化的摆设滑杆。
15. 可选 assertions：若你能给出简单可核对的不变量，可附加 assertions: [{desc, params?, expr?, expect?}]，expr 写基于 params 与 data.value 的四则表达式（如 "Math.abs(data.value-1)<1e-6"）。不要编写复杂测试或副作用代码。"""


TEACHING_PALETTE = {
    "primary": "#2B5B84",
    "accent": "#D96B43",
    "success": "#2E8B57",
    "alert": "#C0392B",
    "ink": "#0F172A",
    "muted": "#6B7280",
}

RETRY_REPAIR_PROMPT = """这是同一次生成的第 2 次尝试。上一次已在沙箱或契约校验中失败，失败原因和出错输入写在 user 消息的 last_error 中。
请逐条修正失败点：真实使用报错中提到的 params 键、输出端口与帧字段；检查除零、对数/开方定义域、空数组与未定义变量。不要只改标题或摘要。"""

RETRY_DEGRADE_PROMPT = """这是第 3 次尝试且前两次均失败。请立即降级为最稳妥的实现：优先改用 preferredView=chart 或只用基础 circle/rect/line/arrow 的精简 shapes；用最直接的算术和显式循环完成计算；减少控件到 1–2 个并在代码中全部使用；保证 8 帧或 1 帧实时响应都能稳定无 NaN 输出。"""

#: 每个视图类型一份精炼标杆 Few-shot；生成时只注入与需求最匹配的 1 份，控制 token 开销。
VIEW_FEW_SHOTS: dict[str, dict[str, Any]] = {
    "panels": {
        "version": 1,
        "prompt": "用同一非负输入比较平方与立方",
        "title": "平方与立方对照",
        "summary": "用同一组采样点展示两种幂次的结果。",
        "preferredView": "panels",
        "controls": [{"key": "x", "label": "最大输入", "value": 2, "min": 1, "max": 3, "step": 0.5}],
        "presets": [{"label": "单位输入", "params": {"x": 1}}, {"label": "较大输入", "params": {"x": 2}}],
        "inputs": [{"id": "x", "label": "最大输入", "kind": "scalar"}],
        "outputs": [{"id": "comparison", "label": "幂次对照", "kind": "customFrames"}],
        "verificationNote": "x=2 时末点分别为 4 和 8。",
        "code": """function run({ inputs, params }) {
  const x = inputs.x?.v ?? params.x ?? 2;
  const samples = [0, x / 2, x];
  const square = samples.map(v => v * v);
  const cube = samples.map(v => v * v * v);
  return { data: { outputs: { comparison: true } }, frames: [{
    title: '幂次对照', caption: '两组横轴均为 0、x/2、x，结果无量纲。',
    panels: [
      { title: 'A · 平方', tone: 'warm', series: [{ label: '平方', values: square }] },
      { title: 'B · 立方', tone: 'cool', series: [{ label: '立方', values: cube }] }
    ]
  }] };
}""",
    },
    "shapes": {
        "prompt": "演示阻尼振子的位移、速度与回复力",
        "title": "阻尼振子受力演示",
        "summary": "质点在弹簧上往复运动，橙色箭头显示回复力、绿色箭头显示速度，右上角 HUD 实时读数。",
        "controls": [
            {"key": "zeta", "label": "阻尼比 ζ", "value": 0.15, "min": 0.02, "max": 0.8, "step": 0.01},
            {"key": "omega", "label": "角频率 ω (rad/s)", "value": 2.4, "min": 1, "max": 5, "step": 0.1},
        ],
        "presets": [
            {"label": "欠阻尼振荡", "params": {"zeta": 0.08, "omega": 2.8}},
            {"label": "过阻尼衰减", "params": {"zeta": 0.7, "omega": 2.0}},
        ],
        "preferredView": "shapes",
        "verificationNote": "t=0 时位移最大、速度为 0；过平衡位置时回复力为 0。",
        "code": """function run({ params }) {
  const zeta = Number(params.zeta ?? 0.15);
  const omega = Number(params.omega ?? 2.4);
  const frames = [];
  for (let i = 0; i < 16; i += 1) {
    const t = i * 0.18;
    const envelope = Math.exp(-zeta * omega * t);
    const phase = omega * Math.sqrt(Math.max(0.05, 1 - zeta * zeta)) * t;
    const x = envelope * Math.cos(phase);
    const v = -zeta * omega * x - envelope * Math.sin(phase);
    const px = 220 + 120 * x;
    const energy = 0.5 * v * v + 0.5 * omega * omega * x * x;
    const spring = Array.from({ length: 13 }, (_, j) => [56 + (px - 74) * j / 12, 140 + (j % 2 ? 9 : -9) * Number(j > 0 && j < 12)]);
    frames.push({
      title: 't = ' + t.toFixed(2) + ' s' + (i === 15 ? ' · 末帧结论' : ''),
      summary: '位移 x=' + x.toFixed(3) + ' m，速度 v=' + v.toFixed(2) + ' m/s，机械能 E=' + energy.toFixed(3) + ' J',
      shapes: {
        viewBox: [440, 240],
        items: [
          { kind: 'rect', x: 20, y: 20, w: 400, h: 200, fill: 'none', stroke: '#6B7280', strokeWidth: 0.6, opacity: 0.35 },
          { kind: 'line', x1: 220, y1: 58, x2: 220, y2: 212, stroke: '#6B7280', strokeWidth: 0.6, dashed: true, opacity: 0.5 },
          ...spring.slice(1).map(([x2, y2], j) => ({ kind: 'line', x1: spring[j][0], y1: spring[j][1], x2, y2, stroke: '#2B5B84', strokeWidth: 2 })),
          { kind: 'rect', x: 36, y: 112, w: 18, h: 56, fill: '#6B7280' },
          { kind: 'circle', cx: px, cy: 140, r: 16, fill: '#2B5B84', label: 'm' },
          { kind: 'arrow', x1: px, y1: 184, x2: px - 46 * v, y2: 184, stroke: '#2E8B57', strokeWidth: 2.4, label: 'v' },
          { kind: 'arrow', x1: px, y1: 96, x2: px - 58 * x, y2: 96, stroke: '#D96B43', strokeWidth: 2.4, label: '回复力' },
          { kind: 'text', x: 286, y: 36, text: 'x=' + x.toFixed(2) + ' m', size: 13, fill: '#0F172A' },
          { kind: 'text', x: 286, y: 54, text: 'E=' + energy.toFixed(2) + ' J', size: 13, fill: '#2B5B84' },
        ],
      },
    });
  }
  return { data: { value: frames.length }, frames };
}""",
    },
    "grid": {
        "prompt": "演示二维网格热扩散，中心热源向四周衰减",
        "title": "二维热扩散",
        "summary": "中心热源随扩散率逐帧向四周传递，暖色深浅表示温度，右上角读数给出中心温度。",
        "controls": [
            {"key": "rate", "label": "扩散率", "value": 0.35, "min": 0.05, "max": 0.6, "step": 0.01},
            {"key": "radius", "label": "初始热斑半径", "value": 3.2, "min": 1, "max": 5, "step": 0.2},
        ],
        "presets": [
            {"label": "缓慢扩散", "params": {"rate": 0.12, "radius": 2.4}},
            {"label": "快速扩散", "params": {"rate": 0.5, "radius": 4.2}},
        ],
        "preferredView": "grid",
        "verificationNote": "热源中心温度最高；每一步相邻格温度按扩散率向中心温度靠拢。",
        "code": """function run({ params }) {
  const rate = Number(params.rate ?? 0.35);
  const radius = Number(params.radius ?? 3.2);
  let cells = Array.from({ length: 12 }, (_, r) => Array.from({ length: 12 }, (_, c) => Math.exp(-((r - 5.5) ** 2 + (c - 5.5) ** 2) / (2 * radius * radius))));
  const frames = [];
  for (let step = 0; step < 10; step += 1) {
    const center = cells[5][5];
    frames.push({
      title: '扩散第 ' + (step + 1) + ' 步',
      summary: '中心温度 ' + center.toFixed(3) + '，扩散率 ' + rate.toFixed(2) + '，热斑半径 ' + radius.toFixed(1),
      grid: { cells: cells.map((row) => row.map((v) => Number(v.toFixed(3)))), min: 0, max: 1, palette: 'heat', activeCell: [5, 5] },
    });
    cells = cells.map((row, r) => row.map((v, c) => {
      const mean = ((cells[r - 1]?.[c] ?? v) + (cells[r + 1]?.[c] ?? v) + (row[c - 1] ?? v) + (row[c + 1] ?? v)) / 4;
      return v + rate * (mean - v);
    }));
  }
  return { data: { value: cells[5][5] }, frames };
}""",
    },
    "chart": {
        "prompt": "演示二阶阻尼振子的时域响应曲线",
        "title": "二阶阻尼响应曲线",
        "summary": "位移随时间的衰减振荡曲线，叠加指数包络参考线，标注阻尼比与角频率。",
        "controls": [
            {"key": "zeta", "label": "阻尼比 ζ", "value": 0.2, "min": 0.05, "max": 1.2, "step": 0.05},
            {"key": "omega", "label": "角频率 ω (rad/s)", "value": 3, "min": 1, "max": 6, "step": 0.25},
        ],
        "presets": [
            {"label": "欠阻尼振荡", "params": {"zeta": 0.12, "omega": 3.5}},
            {"label": "接近临界阻尼", "params": {"zeta": 1.0, "omega": 2.5}},
        ],
        "preferredView": "chart",
        "verificationNote": "t=0 时 y=1；ζ 越小，振荡衰减越慢。",
        "code": """function run({ params }) {
  const zeta = Number(params.zeta ?? 0.2);
  const omega = Number(params.omega ?? 3);
  const frames = [];
  for (let step = 1; step <= 8; step += 1) {
    const tMax = step * 0.8;
    const ys = [];
    const envelope = [];
    for (let i = 0; i <= 60; i += 1) {
      const t = tMax * i / 60;
      ys.push(Number((Math.exp(-zeta * omega * t) * Math.cos(omega * t)).toFixed(4)));
      envelope.push(Number(Math.exp(-zeta * omega * t).toFixed(4)));
    }
    frames.push({
      title: '0 ~ ' + tMax.toFixed(2) + ' s 响应',
      summary: 'ζ=' + zeta.toFixed(2) + '，ω=' + omega.toFixed(2) + ' rad/s，末端位移 y=' + ys[ys.length - 1] + ' m',
      series: [
        { label: '位移 y / m', values: ys },
        { label: '包络 ±e^(-ζωt)', values: envelope },
      ],
    });
  }
  return { data: { value: 0 }, frames };
}""",
    },
    "graph": {
        "prompt": "演示图遍历时节点与边的逐步高亮",
        "title": "图节点逐步遍历",
        "summary": "六节点环形图从起点逐步访问，橙色为当前节点，翠绿为已访问节点与已选边。",
        "controls": [
            {"key": "start", "label": "起点编号", "value": 0, "min": 0, "max": 5, "step": 1},
            {"key": "speed", "label": "每帧前进节点数", "value": 1, "min": 1, "max": 2, "step": 1},
        ],
        "presets": [
            {"label": "从 A 出发", "params": {"start": 0, "speed": 1}},
            {"label": "从 D 出发", "params": {"start": 3, "speed": 2}},
        ],
        "preferredView": "graph",
        "verificationNote": "已访问节点数逐帧增加，最后一帧累计高亮完整路径。",
        "code": """function run({ params }) {
  const labels = ['A', 'B', 'C', 'D', 'E', 'F'];
  const start = Math.max(0, Math.min(5, Math.round(Number(params.start ?? 0))));
  const speed = Math.max(1, Math.min(2, Math.round(Number(params.speed ?? 1))));
  const visited = [];
  const frames = [];
  for (let step = 0; step < 8; step += 1) {
    const current = (start + step * speed) % labels.length;
    if (!visited.includes(current)) visited.push(current);
    const nodes = labels.map((label, i) => ({
      id: 'n' + i, label,
      x: 50 + 32 * Math.cos(i * Math.PI / 3 - Math.PI / 2),
      y: 50 + 34 * Math.sin(i * Math.PI / 3 - Math.PI / 2),
      active: i === current,
      selected: visited.includes(i),
    }));
    const edges = labels.map((_, i) => ({
      from: 'n' + i, to: 'n' + ((i + 1) % labels.length),
      selected: visited.includes(i) && visited.includes((i + 1) % labels.length),
    }));
    frames.push({
      title: '第 ' + (step + 1) + ' 步 · 访问 ' + labels[current],
      summary: '已访问 ' + visited.length + ' 个节点，当前节点 ' + labels[current] + '（共 6 个节点）',
      graph: { nodes, edges },
    });
  }
  return { data: { value: visited.length }, frames };
}""",
    },
    "timeline": {
        "prompt": "演示任务调度的甘特时间轴",
        "title": "CPU 任务调度甘特图",
        "summary": "按任务耗时逐帧追加调度条，橙色为当前任务，翠绿为已完成任务。",
        "controls": [
            {"key": "gap", "label": "切换开销 (s)", "value": 1, "min": 0, "max": 3, "step": 0.5},
            {"key": "seed", "label": "任务序列编号", "value": 0, "min": 0, "max": 3, "step": 1},
        ],
        "presets": [
            {"label": "零切换开销", "params": {"gap": 0, "seed": 0}},
            {"label": "高切换开销", "params": {"gap": 2, "seed": 2}},
        ],
        "preferredView": "timeline",
        "verificationNote": "总完工时间 = 各任务耗时之和 + 切换开销 × 任务间隔数。",
        "code": """function run({ params }) {
  const gap = Number(params.gap ?? 1);
  const seed = Math.round(Number(params.seed ?? 0));
  const durations = [4, 2, 5, 3, 2, 4, 3, 5].map((d, i) => d + ((i + seed) % 2));
  const bars = [];
  let clock = 0;
  const frames = [];
  for (let step = 0; step < 8; step += 1) {
    bars.push({ label: 'P' + (step + 1), start: clock, end: clock + durations[step] });
    clock += durations[step] + gap;
    frames.push({
      title: '调度 P' + (step + 1) + '（耗时 ' + durations[step] + ' s）',
      summary: '已完成 ' + (step + 1) + ' 个任务，累计时钟 ' + (clock - gap).toFixed(1) + ' s，切换开销 ' + gap.toFixed(1) + ' s',
      timeline: [{ label: 'CPU 调度', segments: bars.slice() }],
    });
  }
  return { data: { value: clock }, frames };
}""",
    },
    "table": {
        "prompt": "演示递推数列的逐轮迭代表格",
        "title": "递推数列迭代表",
        "summary": "显示每轮系数、上一步与当前值，末帧给出收敛/发散结论。",
        "controls": [
            {"key": "ratio", "label": "增长系数 r", "value": 1.4, "min": 0.6, "max": 2.2, "step": 0.1},
            {"key": "start", "label": "初始值", "value": 10, "min": 1, "max": 20, "step": 1},
        ],
        "presets": [
            {"label": "衰减数列", "params": {"ratio": 0.8, "start": 18}},
            {"label": "增长数列", "params": {"ratio": 1.5, "start": 6}},
        ],
        "preferredView": "table",
        "verificationNote": "第 k 轮的值等于上一轮乘以系数 r。",
        "code": """function run({ params }) {
  const ratio = Number(params.ratio ?? 1.4);
  const start = Number(params.start ?? 10);
  let value = start;
  const rows = [];
  const frames = [];
  for (let k = 1; k <= 8; k += 1) {
    const previous = value;
    value = Number((value * ratio).toFixed(3));
    rows.push([String(k), ratio.toFixed(2), previous.toFixed(3), value.toFixed(3)]);
    frames.push({
      title: '第 ' + k + ' 轮迭代' + (k === 8 ? ' · 结论' : ''),
      summary: 'r=' + ratio.toFixed(2) + '，第 ' + k + ' 轮值 ' + value.toFixed(3),
      columns: ['轮次', '系数 r', '上一步', '当前值'],
      rows: rows.slice(),
    });
  }
  return { data: { value: value }, frames };
}""",
    },
}

FEW_SHOT_KEYWORDS: dict[str, tuple[str, ...]] = {
    "panels": ("对照面板", "复合面板"),
    "shapes": ("力", "运动", "几何", "弹簧", "振子", "碰撞", "电路", "矢量", "轨迹", "摆", "抛体", "受力", "示意"),
    "grid": ("热", "扩散", "卷积", "迷宫", "动态规划", "生命游戏", "网格", "矩阵填充"),
    "chart": ("曲线", "函数", "响应", "分布", "概率", "密度", "滴定", "学习率", "损失", "敏感", "拟合", "增长", "容量"),
    "graph": ("图", "树", "节点", "路径", "最短路", "生成树", "遍历", "拓扑"),
    "timeline": ("调度", "甘特", "时间轴", "磁盘", "进程", "排队", "流水", "工期"),
    "table": ("真值表", "迭代表", "步骤表", "递推", "查找表"),
}


def pick_view_few_shot(prompt: str, preferred_view: str | None = None) -> tuple[str, dict[str, Any]]:
    """按 preferredView 或需求关键词挑选 1 份标杆 Few-shot。"""
    if preferred_view in VIEW_FEW_SHOTS:
        view = str(preferred_view)
    else:
        lowered = prompt or ""
        scores = {view: sum(1 for word in words if word in lowered) for view, words in FEW_SHOT_KEYWORDS.items()}
        best = max(scores.values())
        view = next(view for view, score in scores.items() if score == best) if best > 0 else "chart"
    return view, VIEW_FEW_SHOTS[view]


FUSE_SYSTEM_PROMPT = """你是定象坊的 AI 积木语义融合引擎。用户框选了画布上的多个积木（含连线与外部接口），请按用户融合意图将它们重铸为一块紧凑、可交互、同屏联动展示的单个 AI 规则方块 JSON。
只输出一个 JSON 对象，不输出 Markdown 或解释。字段与普通 AI 规则方块完全一致：
version=1、prompt、title、summary、textLabel(可选)、defaultText(可选)、controls、presets、inputs(可选)、outputs(可选)、preferredView、code、verificationNote。
核心融合要求：
1. 合并重复或语义相近的参数，保留最核心的可调控件（controls 数量 1–8 个）。即使 external_ports.inputs 非空，也请至少保留 1 个 controls 作为同步控件；确实没有可调参数时才可省略。
2. 在同一帧中通过 shapes / series（多条对比曲线） / grid / table 联合呈现原多个积木的关键结果，避免信息丢失。
3. 若 external_ports.inputs 非空：在输出的 inputs 中保留这些外部输入端口的 id、label、kind。读取约定：标量端口是 inputs[portId] = { kind: 'scalar', v: number }，必须用 inputs[portId].v 取数，不能把 inputs[portId] 直接当数字；矩阵用 inputs[portId].a/b/c/d，函数用 samples。未连线时优雅回退到控件参数或默认值。也可兼容 upstream 中的同名字段。
4. 若 external_ports.outputs 非空：在输出的 outputs 中保留对应外部输出端口的 id、label、kind（scalar/series/customFrames）。返回值必须是 { data: { value: 首个标量, outputs: { portId: 数值或数字数组 } }, frames: [...] }；不要把 outputs/value 放在最外层。每个声明输出都要写入 data.outputs[portId]，首个标量同时写入 data.value。
5. 严格遵守同步纯函数沙箱限制：禁止 fetch/window/document/parent/top/self/globalThis/Date/performance/Math.random/eval/async/await，确保在 300ms 内完成计算，输出 2–20 帧，提供 2–3 组 presets 和可手算核对的 verificationNote。"""


COMPOSITE_SUMMARY_PROMPT = """你是定象坊的模块命名助手。根据给定的复合积木内部节点、连线与端口摘要，生成一个简洁贴切的中文模块名称和一句话功能简介。
只输出一个 JSON 对象：{"title": "2~14字中文模块名", "summary": "15~80字一句话说明该模块接收什么输入、计算或展示什么内容"}。不输出 Markdown 或额外文字。"""


COMPOSE_MODEL_PROMPT = """你负责识别用户要求的实验模型，并查找实际可用的实现。只输出 JSON 对象：
{"models":[{"name":"用户要的模型","requirement":"必须实现的机制、参数或边界条件","catalog_type":null,"existing_id":null}],"support_types":["辅助积木的精确 type"]}
逐一列出请求中的核心模型或计算机制。catalog_type 只能填目录中确实实现该机制的精确 type，existing_id 只能填现有画布中确实实现该机制的积木 id。两者最多选一个；优先使用用户明确指定的已有积木，否则优先使用匹配的内置、再使用个人积木。只知道学科相近、标题相似、端口兼容，或缺少机制依据时，两个字段都填 null。用户要求现造时也填 null。不可把未知机制映射为常见实验。
辅助类型只选请求确实需要的输入、观测或变换工具，不把不匹配的核心加进来。图表、动画和读数属于模型的输出要求，应写进该模型的 requirement，不能单独列为缺失核心。耦合方程和同一模型的多条曲线也只列为一个核心。对照实验若两组共享输入、目标及单位，将两种分支的计算要求写在一个核心的 requirement 中。只有实际能同时完成两组所需计算的已有积木才匹配。
挑选内置积木时逐项核对 supports 与 wired_controls：需求里点到但该块不支持或不给对应命名输入口的机制（例如要求独立调头数、因果掩码，而该块只能调 dₖ），必须视为不匹配，catalog_type 置为 null 后现造。不要因为标题含同名机制就复用。"""


COMPOSE_SUPPORT_TYPES = {
    "slider", "ticker", "universalStageView", "functionSource", "functionPlot", "matrixSource",
    "trailView", "energyMeter", "fieldView", "squareView", "textNote", "latexNote",
}

#: 内置积木实际支持的机制与可连线控件。选型阶段据此判断需求能否由某个内置块完整承担：
#: 只有当需求里点名的每一项机制都落在该块的 ``mechanisms`` 且所需控制项都能通过命名输入口连线时，
#: 才允许把它锁定为必需核心；否则必须走现造核心路径，避免"名字相近但算不出要求结果"的错配。
BUILTIN_CAPABILITIES: dict[str, dict[str, Any]] = {
    "attentionAB": {
        "mechanisms": {"scaled_attention_ab"},
        "controls": {"dk"},  # 只提供维度 dₖ 标量输入，无法独立调头数或因果掩码
        "summary": "缩放前后注意力热图 A/B；唯一标量输入是 dₖ",
    },
    "optimizerArena": {
        "mechanisms": {"optimizer_compare"},
        "controls": {"steps"},  # 仅步数一个标量输入，地形/起点/学习率都取内部默认
        "summary": "四种优化器地形赛跑；唯一标量输入是步数",
    },
    "studyOptim": {
        "mechanisms": {"optimizer_compare"},
        "controls": {"terrain", "initial_x", "initial_y", "lr", "steps"},
        "summary": "优化器更新轨迹；地形/起点/学习率/步数五路标量输入",
    },
}

#: 需求关键词 → 所需机制。命中多个关键词即要求该核心同时满足全部机制。
_MECHANISM_KEYWORDS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("scaled_attention_ab", ("缩放", "缩放点积", "scaled", "除以", "√dk", "√dₖ", "dₖ", "dk")),
    ("head_split", ("多头", "头数", "注意力头", "head")),
    ("causal_mask", ("因果", "掩码", "mask", "masked")),
    ("optimizer_compare", ("优化器", "梯度下降", "动量", "momentum", "sgd", "adam")),
)

#: 需求关键词 → 所需可连线控件。内置块要有对应命名输入口才能被外部滑杆驱动。
_CONTROL_KEYWORDS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("lr", ("学习率", "learning rate", " lr", "步长")),
    ("terrain", ("地形", "目标函数", "损失函数", "凸函数")),
    ("initial_x", ("起点", "初始位置", "初值", "initial")),
    ("initial_y", ("起点", "初始位置", "初值", "initial")),
    ("steps", ("步数", "迭代次数", "epoch")),
    ("dk", ("dₖ", "dk", "维度")),
)


def _required_mechanisms(text: str) -> set[str]:
    lowered = (text or "").lower()
    return {mechanism for mechanism, words in _MECHANISM_KEYWORDS
            if any(word in lowered for word in words)}


def _required_controls(text: str) -> set[str]:
    lowered = (text or "").lower()
    required = {control for control, words in _CONTROL_KEYWORDS
                if any(word in lowered for word in words)}
    # 只点名起点一处时，x/y 视为一组需要同时可调。
    if "initial_x" in required:
        required.add("initial_y")
    return required


def _capability_gap(model_type: str, text: str) -> tuple[set[str], set[str]]:
    """某个内置块相对需求缺失的 (机制, 控件)；两者都为空表示它能完整承担。"""
    capability = BUILTIN_CAPABILITIES.get(model_type)
    if capability is None:
        return set(), set()
    return (_required_mechanisms(text) - capability["mechanisms"],
            _required_controls(text) - capability["controls"])


def _reject_incapable_builtin(model_type: str, text: str, *, target: str | None = None) -> None:
    """把不满足需求的内置块拒为“必需核心”，迫使现造能完整承担的实现。"""
    gap_mechanisms, gap_controls = _capability_gap(model_type, text)
    if not gap_mechanisms and not gap_controls:
        return
    missing: list[str] = []
    if gap_mechanisms:
        missing.append(f"机制 {sorted(gap_mechanisms)}")
    if gap_controls:
        missing.append(f"可连线控件 {sorted(gap_controls)}")
    label = target or model_type
    raise ValueError(
        f"内置积木 {label} 缺少所需{'、'.join(missing)}，不能完整承担该需求；"
        "请改用 null 匹配，现造 aiRuleBlock 同时计算这些机制并连接独立控件"
    )


COMPOSE_SYSTEM_PROMPT = """你是定象坊的积木实验编排师。根据用户需求和提供的可用积木目录（catalog）以及画布现有积木（existing_nodes），规划要添加的积木与精确连线，使整套实验能够直接运行。
只输出一个 JSON 对象，不输出 Markdown 或额外解释：
{
  "title": "实验方案标题(<=24字)",
  "summary": "一句话说明数据如何从源积木流向变换和视图(<=120字)",
  "model_refs": ["按 required_models 的顺序为每个核心模型填写使用的节点 ref 或现有 id"],
  "add_nodes": [
    {"ref": "n1", "type": "目录中的精确type", "label": "可选中文别名", "params": {"可选有限数值参数": 1}, "text": "可选表达式或说明文本"}
  ],
  "wires": [
    {"from": "已有节点id或add_nodes中的ref", "fromPort": "源输出端口id(通常为out)", "to": "已有节点id或add_nodes中的ref", "toPort": "目标输入端口id(通常为in)"}
  ]
}
硬性规则：
1. 优先复用匹配的内置真内核积木，其次复用 source="custom" 的积木；若用户明确指定个人积木，使用对应精确 custom:... 类型。除允许现造的 aiRuleBlock 外，type 必须来自 catalog。
2. wires 中每条连线的 from/to 必须指向 existing_nodes 的 id 或 add_nodes 的 ref，且 from != to；fromPort 必须来自源节点的 outputs，toPort 必须来自目标节点的 inputs，且端口类型 kind 必须兼容（若输入口无 kind 约束则可接任意类型）。
3. 严禁构成纯同步依赖环（除非环路经过 delayRegister 延迟寄存器）。
4. mode="compose" 时：required_models 列出每个必需核心与匹配结果。指定 existing_id 时用该现有积木，指定 catalog_type 时使用该精确类型，两者皆空时必须现造实现 requirement 的 aiRuleBlock。model_refs 必须逐项指向这些核心积木。通用源和视图只能辅助核心，禁止替换用户指定的机制。
5. mode="wire_existing" 时：优先把 existing_nodes 里尚未连线的积木按端口类型合理连接成完整实验；仅在确实缺少关键源或视图时才补充积木。
6. forge_limit 大于 0 且目录缺少所需核心模型时，为每个缺失核心新增一块 aiRuleBlock，让它同时计算模型并输出所需的图表或动画帧。多条曲线需要同屏时，统一放进一个 customFrames 输出接通用舞台；通用舞台只有一个输入。每块必须有 rule_spec: {prompt, title, summary, preferredView, inputs, outputs, controls_hint}。preferredView 为 auto/shapes/grid/chart/graph/timeline/table/panels。inputs/outputs 各最多 4 个 {id,label,kind}，id 为英文标识符，输出只允许 scalar/series/customFrames。连线精确使用声明的端口；现造块的标量输入应接独立 slider，输出要接类型兼容的观测块，例如 universalStageView。需由其他积木分别消费的曲线也可以作为独立输出。
7. wire_existing 中，先尝试直接兼容连线。若逻辑上应相连但类型不匹配，对每条需要桥接的连线可用 aiRuleBlock 转换，例如 matrix2/function 转 scalar/series；已有节点作为桥接两端。
8. 若添加 functionSource，请在 text 中提供合法表达式（如 "sin(x)+0.5*x"）；若添加 slider，必须显式设置 params: { v, min, max, step }，v 落在量程内。
9. 滑杆量程规范：step 必须让用户能精细调节；遇到跨越多个数量级的物理/化学量（弱酸电离常数 Ka≈10^-5、信噪比、电容/电感），优先采用对数尺度参数（pKa、dB、μF/mH）并在 aiRuleBlock 计算时换算，禁止用 0~1 线性滑杆硬调极小区间。
10. 所有下游指标展示/读数节点必须设置清晰的中文 title，包含指标名与单位（如「LTV 客户生命周期价值 ($)」「平衡常数 K」），禁止裸数字展示；每个视图/图表/指标块必须至少接入 1 条数据线。
11. 拓扑自检：每个滑杆或输入源必须至少接出 1 条线，并接到真正支持该类型的命名输入口；若目标内置块没有对应输入口，改用声明了该命名输入口的 aiRuleBlock，或移除多余悬空滑杆。整套实验至少包含 1 个可调滑杆或带 controls 的交互积木。
12. 当 previous_plan 非空时表示多轮增量修改：在保留其已可用积木与连线的基础上做增删改，未被要求删除的节点 ref 与连线尽量保持不变；输出完整的新方案（add_nodes 与 wires 都是全量），不要只返回差异。
13. 对明确要求同源 A/B 对照或机制探究的需求，复用确实支持对照的核心。缺少核心时，可用文字便签说明探究目标，按需用独立 slider 接到一个 aiRuleBlock 的命名输入，设 preferredView=panels，把同帧对照图以 customFrames 输出接 universalStageView.in。例如对比梯度下降与动量时，在同一核心中用相同目标、初值、学习率和步数计算两条轨迹。单个正态密度曲线等简单需求保持轻量拓扑，按需使用已有曲线视图。
14. 复用多输入内置模型（如 studyOptim）时，必须把它声明的每一个命名标量输入都接线：学习率等由外部滑杆驱动，地形、起点、步数等固定值也各自接一个默认参数滑杆，不能只接一路。确认下游视图拿到所需全部曲线（如轨迹视图同时接 SGD 与 Momentum），否则整块会返回空结果。若需要收敛曲线，再接实际损失序列。"""


def _invoke_rule_llm(
    *,
    system_prompt: str,
    context: dict[str, Any],
    fallback_prompt: str,
    error_prefix: str = "AI 规则生成失败",
    min_controls: int = 1,
    min_presets: int = 2,
) -> dict[str, Any]:
    settings = get_settings()
    if not settings.llm_api_key.strip() or not settings.llm_model.strip() or settings.llm_provider.strip().lower() == "none":
        raise AiRuleUnavailable("未配置主力模型 LLM_API_KEY，可展开代码抽屉手动编写规则")
    transport = HttpxTransport()
    started = time.monotonic()
    normalized: dict[str, Any] | None = None

    def send(url: str, *, headers: dict[str, str], json_body: dict[str, Any]):
        remaining = float(settings.llm_timeout_s) - (time.monotonic() - started)
        if remaining <= 0:
            raise TimeoutError("AI 规则生成超时，请缩短描述后重试")
        return transport.post(url, headers=headers, json_body=json_body, timeout=min(float(settings.llm_timeout_s), remaining))

    def validate(data: dict[str, Any]) -> None:
        nonlocal normalized
        normalized = normalize_rule_payload(data, fallback_prompt=fallback_prompt)
        contract = context.get("port_contract", {})
        for direction in ("inputs", "outputs"):
            if direction in contract:
                normalized[direction] = contract[direction]
        if any(port["id"] == "out" and port["kind"] != "customFrames" for port in contract.get("outputs", [])):
            normalized["namedOut"] = True
        if len(normalized["controls"]) < min_controls:
            raise ValueError("至少需要 1 个 controls 参数")
        if len(normalized.get("presets") or []) < min_presets:
            raise ValueError("需要提供 2–3 组 presets 预设")
        if not normalized.get("verificationNote"):
            raise ValueError("缺少 verificationNote 手算核对说明")

    try:
        complete_json(
            base_url=settings.llm_base_url,
            api_key=settings.llm_api_key,
            send=send,
            response_model=JsonObject,
            validator=validate,
            max_retries=1,
            model=settings.llm_model,
            temperature=0.2,
            max_tokens=6000,
            **({"extra_body": {"thinking": {"type": "disabled"}}}
               if settings.llm_provider.strip().lower() == "maas" else {}),
            messages=[
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": json.dumps(context, ensure_ascii=False)},
            ],
        )
    except Exception as exc:  # noqa: BLE001 - convert provider/validation errors to one API message
        kind = type(exc).__name__
        if isinstance(exc, TimeoutError) or "Timeout" in kind:
            message = "模型调用超时，请稍后重试或缩短描述"
        elif "Connection" in kind or "Connect" in kind:
            message = "模型连接失败，请检查后端 LLM_BASE_URL、网络，或展开代码抽屉手动编写规则"
        elif isinstance(exc, ValidationError):
            detail = exc.errors(include_input=False, include_url=False, include_context=False)[0]
            message = detail["msg"].removeprefix("Value error, ")[:300]
        else:
            message = str(exc).splitlines()[0][:300] if str(exc) else kind
        raise AiRuleUnavailable(f"{error_prefix}：{message}") from exc
    if normalized is None:
        raise AiRuleUnavailable(f"{error_prefix}：模型没有返回可用规则")
    return normalized


def generate_ai_rule(
    prompt: str,
    *,
    current_payload: dict[str, Any] | None = None,
    last_error: str | None = None,
    upstream_hints: list[str] | None = None,
    port_contract: dict[str, Any] | None = None,
    retry_attempt: int = 0,
) -> dict[str, Any]:
    if prompt == person_boat.FORGE_PROMPT or (
        current_payload is None and not port_contract and person_boat.is_standard_request(prompt)
    ):
        return normalize_rule_payload(person_boat.rule_payload())
    clean_contract = _clean_port_contract(port_contract) if port_contract else None
    view, few_shot = pick_view_few_shot(prompt, (clean_contract or {}).get("preferredView"))
    context = {
        "prompt": prompt[:2000],
        "current_payload": current_payload if isinstance(current_payload, dict) else None,
        "last_error": (last_error or "")[:1200],
        "upstream_hints": [str(item)[:600] for item in (upstream_hints or [])][:8],
        "few_shot_view": view,
        "few_shot": few_shot,
    }
    if clean_contract:
        context["port_contract"] = clean_contract
    # 升级重试：第 2 次定向修复，第 3 次降级到稳定视图与显式算术。
    attempt = max(0, min(2, int(retry_attempt) if isinstance(retry_attempt, int) else 0))
    system_prompt = SYSTEM_PROMPT
    if attempt >= 1 and context["last_error"]:
        system_prompt = f"{SYSTEM_PROMPT}\n{RETRY_REPAIR_PROMPT}"
    if attempt >= 2:
        retry = ("保留 panels 与原有端口契约，简化为一帧、两块对照面板，"
                 "减少采样点并确保输入能改变数值。" if (clean_contract or {}).get("preferredView") == "panels"
                 else RETRY_DEGRADE_PROMPT)
        system_prompt = f"{system_prompt}\n{retry}"
    return _invoke_rule_llm(
        system_prompt=system_prompt,
        context=context,
        fallback_prompt=prompt,
        error_prefix="AI 规则生成失败",
    )


def fuse_ai_rule(
    nodes_summary: list[dict[str, Any]],
    wires_summary: list[dict[str, Any]],
    external_ports: dict[str, Any],
    user_prompt: str,
    *,
    current_payload: dict[str, Any] | None = None,
    last_error: str | None = None,
) -> dict[str, Any]:
    """将多个选中积木按用户语义意图融合为单块综合 aiRuleBlock。"""

    if len(nodes_summary) < 2:
        raise AiRuleUnavailable("AI 融合至少需要选中 2 个积木")
    context = {
        "user_prompt": user_prompt[:2000],
        "nodes_summary": nodes_summary[:6],
        "wires_summary": wires_summary[:30],
        "external_ports": external_ports,
        "current_payload": current_payload if isinstance(current_payload, dict) else None,
        "last_error": (last_error or "")[:1200],
    }
    return _invoke_rule_llm(
        system_prompt=FUSE_SYSTEM_PROMPT,
        context=context,
        fallback_prompt=user_prompt,
        error_prefix="AI 积木融合失败",
        min_controls=0,
        min_presets=0,
    )


def summarize_composite(
    nodes_summary: list[dict[str, Any]],
    wires_summary: list[dict[str, Any]],
    ports_summary: list[dict[str, Any]],
) -> dict[str, str]:
    """根据复合积木内部拓扑结构，调用轻量模型自动生成中文模块名与一句话简介。"""

    settings = get_settings()
    if not settings.llm_api_key.strip() or not settings.llm_model.strip() or settings.llm_provider.strip().lower() == "none":
        raise AiRuleUnavailable("未配置主力模型 LLM_API_KEY，请手动输入模块名称与简介")
    transport = HttpxTransport()
    started = time.monotonic()
    parsed: dict[str, str] | None = None

    def send(url: str, *, headers: dict[str, str], json_body: dict[str, Any]):
        remaining = min(20.0, float(settings.llm_timeout_s)) - (time.monotonic() - started)
        if remaining <= 0:
            raise TimeoutError("AI 自动命名超时")
        return transport.post(url, headers=headers, json_body=json_body, timeout=remaining)

    def validate(data: dict[str, Any]) -> None:
        nonlocal parsed
        if not isinstance(data, dict):
            raise ValueError("必须返回 JSON 对象")
        title = _text(data.get("title"), 32)
        summary = _text(data.get("summary"), 200)
        if not title:
            raise ValueError("缺少模块名称 title")
        parsed = {"title": title, "summary": summary}

    context = {
        "nodes": nodes_summary[:24],
        "wires": wires_summary[:40],
        "ports": ports_summary[:20],
    }
    try:
        complete_json(
            base_url=settings.llm_base_url,
            api_key=settings.llm_api_key,
            send=send,
            response_model=JsonObject,
            validator=validate,
            max_retries=1,
            model=settings.llm_model,
            temperature=0.3,
            max_tokens=400,
            **({"extra_body": {"thinking": {"type": "disabled"}}}
               if settings.llm_provider.strip().lower() == "maas" else {}),
            messages=[
                {"role": "system", "content": COMPOSITE_SUMMARY_PROMPT},
                {"role": "user", "content": json.dumps(context, ensure_ascii=False)},
            ],
        )
    except Exception as exc:  # noqa: BLE001
        message = str(exc).splitlines()[0][:200] if str(exc) else type(exc).__name__
        raise AiRuleUnavailable(f"AI 自动命名失败：{message}") from exc
    if parsed is None:
        raise AiRuleUnavailable("AI 自动命名失败：模型未返回有效结果")
    return parsed


def _compose_ports(raw: Any, *, output: bool) -> list[dict[str, Any]]:
    ports = []
    seen = set()
    kinds = ALLOWED_OUTPUT_KINDS if output else ALLOWED_INPUT_KINDS
    for item in raw if isinstance(raw, list) else []:
        if not isinstance(item, dict):
            continue
        key = _text(item.get("id"), 40)
        label = _text(item.get("label"), 32)
        kind = _text(item.get("kind"), 32)
        if not KEY_RE.fullmatch(key) or not label or key in seen:
            continue
        if (output or kind) and kind not in kinds:
            continue
        ports.append({"id": key, "label": label, **({"kind": kind} if kind else {})})
        seen.add(key)
        if len(ports) == 4:
            break
    return ports


def _clean_port_contract(raw: dict[str, Any]) -> dict[str, Any]:
    contract = {
        key: _compose_ports(raw[key], output=key == "outputs")
        for key in ("inputs", "outputs") if key in raw
    }
    view = _text(raw.get("preferredView"), 20)
    if view in VIEWS:
        contract["preferredView"] = view
    hints = raw.get("controls_hint")
    if isinstance(hints, list):
        contract["controls_hint"] = [text for item in hints[:6] if (text := _text(item, 120))]
    return contract


def _normalize_compose_rule_spec(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    prompt = _text(raw.get("prompt"), 600)
    title = _text(raw.get("title"), 32)
    contract = _clean_port_contract(raw)
    if not prompt or not title or "preferredView" not in contract:
        return None
    spec: dict[str, Any] = {
        **contract, "prompt": prompt, "title": title, "summary": _text(raw.get("summary"), 120),
        "inputs": contract.get("inputs", []),
        "outputs": contract.get("outputs") or [{"id": "out", "label": "核心数值", "kind": "scalar"}],
    }
    # 已验收内核直接携带现成实现：前端据此做一次沙箱校验后落地，不再调用铸造模型。
    if isinstance(raw.get("payload"), dict):
        try:
            spec["payload"] = normalize_rule_payload(raw["payload"], fallback_prompt=prompt)
        except ValueError:
            pass
    return spec


MAX_COMPOSE_ADD_NODES = 10
MAX_COMPOSE_WIRES = 24
ADDITIVE_PROMPT_RE = re.compile(r"再接|再加|再新增|新增|新加|增加|添加|补上|补一个|追加|额外|还要|同时接")


def _merge_previous_plan(raw: dict[str, Any], previous_plan: dict[str, Any]) -> dict[str, Any]:
    """增量修改兜底：把 previous_plan 中未出现在新方案里的积木与连线补回，避免模型误删既有实验。"""
    merged = dict(raw)
    raw_nodes = merged.get("add_nodes")
    nodes = [node for node in raw_nodes if isinstance(node, dict)] if isinstance(raw_nodes, list) else []
    existing_refs = {node.get("ref") for node in nodes if isinstance(node.get("ref"), str)}
    previous_nodes = previous_plan.get("add_nodes")
    if isinstance(previous_nodes, list):
        for node in previous_nodes:
            if not isinstance(node, dict):
                continue
            ref = node.get("ref")
            if isinstance(ref, str) and ref and ref not in existing_refs:
                nodes.append(node)
                existing_refs.add(ref)
    merged["add_nodes"] = nodes

    raw_wires = merged.get("wires")
    wires = [wire for wire in raw_wires if isinstance(wire, dict)] if isinstance(raw_wires, list) else []
    seen_targets = {(wire.get("to"), wire.get("toPort")) for wire in wires}
    previous_wires = previous_plan.get("wires")
    if isinstance(previous_wires, list):
        for wire in previous_wires:
            if not isinstance(wire, dict):
                continue
            target = (wire.get("to"), wire.get("toPort"))
            if target in seen_targets:
                continue
            wires.append(wire)
            seen_targets.add(target)
    merged["wires"] = wires
    return merged

VIEW_NODE_TYPES = {
    "universalStageView", "functionPlot", "trailView", "energyMeter", "fieldView", "squareView",
}
INTERACTIVE_TYPES = {
    "slider", "ticker", "functionSource", "matrixSource", "graphSource", "arraySource",
    "memAddrSource", "pageRefSource", "vectorFieldSource", "bizTableSource",
    "springOsc", "projectile", "pendulum", "rotor",
}

#: 需求点名这些机制时，现造核心必须至少提供两个独立标量滑杆来驱动对照。
_PANORAMA_DRIVER_KEYS = {
    "scaled_attention_ab": ("scale", "缩放系数", 0.5, 2, 0.5, 1),
    "head_split": ("heads", "注意力头数", 1, 2, 1, 1),
    "causal_mask": ("mask", "因果掩码", 0, 1, 1, 0),
    "optimizer_compare": ("lr", "学习率", 0.001, 1, 0.001, 0.05),
}

#: 内置核心接通用舞台时优先使用的输出端口。
BUILTIN_STAGE_SOURCE = {
    "attentionAB": "out", "optimizerArena": "out",
}

#: 内置多输入核心在骨架兜底时必须逐口接线的标量滑杆：(端口, 标签, 初值, 最小, 最大, 步长)。
BUILTIN_INPUT_DEFAULTS: dict[str, tuple[tuple[str, str, float, float, float, float], ...]] = {
    "studyOptim": (
        ("地形", "地形（碗 / 鞍点 / 山谷）", 0, 0, 2, 1),
        ("起点 x", "起点 x", -1.5, -5, 5, 0.05),
        ("起点 y", "起点 y", 1.5, -5, 5, 0.05),
        ("学习率", "学习率", 0.05, 0.001, 1, 0.001),
        ("步数", "步数", 60, 0, 200, 1),
    ),
    "optimizerArena": (("in", "步数", 60, 0, 200, 1),),
    "attentionAB": (("in", "dₖ", 16, 2, 64, 1),),
}

#: 内置核心在骨架兜底时使用的观测视图及需要逐口连线的输出端口。
BUILTIN_SINK_VIEW: dict[str, tuple[str, tuple[tuple[str, str], ...]]] = {
    # 核心 → (视图类型, ((核心输出端口, 视图输入端口), ...))
    "studyOptim": ("studyTrajectory", (("SGD", "SGD"), ("Momentum", "Momentum"),
                                      ("RMSProp", "RMSProp"), ("Adam", "Adam"))),
    "optimizerArena": ("universalStageView", (("out", "in"),)),
    "attentionAB": ("universalStageView", (("out", "in"),)),
}


def _build_forge_skeleton(model: dict[str, str], ref: str, text: str) -> dict[str, Any]:
    """当模型拒绝/忘记现造必需核心时，确定性地补一个可运行的 aiRuleBlock 骨架。

    生成 note(说明) + core(现造) + 两个标量滑杆 + universalStageView，并连成可直接应用的拓扑。
    核心 rule_spec 的 prompt 会带上机制要求与用户原始描述，交给铸造阶段补全代码。
    """
    name = model["name"]
    mechanisms = _required_mechanisms(f"{name} {model['requirement']} {text}")
    drivers: list[tuple[str, str, float, float, float, float]] = []
    for mechanism in ("scaled_attention_ab", "head_split", "causal_mask", "optimizer_compare"):
        if mechanism in mechanisms:
            drivers.append(_PANORAMA_DRIVER_KEYS[mechanism])  # type: ignore[arg-type]
    if not drivers:
        drivers = [("x", "输入", 0, 2, 0.5, 1), ("scale", "缩放系数", 0.5, 2, 0.5, 1)]
    drivers = drivers[:4]
    inputs = [{"id": key, "label": label, "kind": "scalar"} for key, label, *_ in drivers]
    stage_ref = f"{ref}View"
    note_ref = f"{ref}Note"
    nodes: list[dict[str, Any]] = [
        {"ref": note_ref, "type": "textNote",
         "text": f"探究目标：用同一组输入对照「{name}」的机制，并用滑杆验证数值联动。"},
        {"ref": ref, "type": "aiRuleBlock", "label": name, "rule_spec": {
            "prompt": f"用同一组输入对照「{name}」的机制。{model['requirement']}",
            "title": name, "summary": model["requirement"][:120],
            "preferredView": "panels", "inputs": inputs,
            "outputs": [{"id": "out", "label": "对照面板", "kind": "customFrames"}],
            "controls_hint": [label for _, label, *_ in drivers],
        }},
        {"ref": stage_ref, "type": "universalStageView"},
    ]
    wires: list[dict[str, str]] = [{"from": ref, "fromPort": "out", "to": stage_ref, "toPort": "in"}]
    for index, (key, _label, _min, _max, _step, value) in enumerate(drivers):
        slider_ref = f"{ref}Src{index}"
        nodes.append({"ref": slider_ref, "type": "slider",
                      "params": {"v": value, "min": _min, "max": _max, "step": _step}})
        wires.append({"from": slider_ref, "fromPort": "out", "to": ref, "toPort": key})
    return {"title": name, "summary": model["requirement"][:200], "add_nodes": nodes, "wires": wires}


def _forge_skeleton_plan(models: list[dict[str, str]], existing_ids: set[str], text: str,
                         allow_forge: bool) -> dict[str, Any] | None:
    """为全部必需核心各生成一块骨架；存在精确现有积木/内置类型时保留原类型。"""
    if not models:
        return None
    add_nodes: list[dict[str, Any]] = []
    wires: list[dict[str, str]] = []
    used: set[str] = set(existing_ids)
    for index, model in enumerate(models):
        # 已明确匹配到现有积木或支持该机制的内置类型时，直接复用，不现造。
        if model["existing_id"]:
            continue
        if model["catalog_type"]:
            ref = model["catalog_type"]
            stage_ref = f"view{index}"
            while ref in used:
                ref += "_"
            while stage_ref in used:
                stage_ref += "_"
            used.update({ref, stage_ref})
            add_nodes.append({"ref": ref, "type": model["catalog_type"], "label": model["name"]})
            # 内置多输入核心必须补齐标量输入口，并把全部输出接到观测视图，否则仪器态空转。
            sink = BUILTIN_SINK_VIEW.get(model["catalog_type"])
            if sink:
                view_type, port_pairs = sink
                add_nodes.append({"ref": stage_ref, "type": view_type, "label": f"{model['name']} 展示"})
                for from_port, to_port in port_pairs:
                    wires.append({"from": ref, "fromPort": from_port, "to": stage_ref, "toPort": to_port})
            else:
                add_nodes.append({"ref": stage_ref, "type": "universalStageView", "label": f"{model['name']} 展示"})
                out_port = BUILTIN_STAGE_SOURCE.get(model["catalog_type"], "out")
                wires.append({"from": ref, "fromPort": out_port, "to": stage_ref, "toPort": "in"})
            for input_index, (key, label, value, lo, hi, step) in enumerate(
                    BUILTIN_INPUT_DEFAULTS.get(model["catalog_type"], ())):
                slider_ref = f"{ref}Src{input_index}"
                while slider_ref in used:
                    slider_ref += "_"
                used.add(slider_ref)
                add_nodes.append({"ref": slider_ref, "type": "slider", "label": label,
                                  "params": {"v": value, "min": lo, "max": hi, "step": step}})
                wires.append({"from": slider_ref, "fromPort": "out", "to": ref, "toPort": key})
            continue
        if not allow_forge:
            return None
        ref = f"core{index}"
        while ref in used:
            ref += "_"
        used.add(ref)
        skeleton = _build_forge_skeleton(model, ref, text)
        add_nodes.extend(skeleton["add_nodes"])
        wires.extend(skeleton["wires"])
    if not add_nodes:
        return None
    return {"title": models[0]["name"] if len(models) == 1 else "AI 对照实验",
            "summary": "按必需机制组合核心并连接独立控件与通用舞台。",
            "add_nodes": add_nodes, "wires": wires}


def _catalog_port_map(catalog: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    """从完整目录提炼类型级端口/徽章信息，供拓扑自检使用。"""
    mapping: dict[str, dict[str, Any]] = {}
    for item in catalog:
        if not isinstance(item, dict):
            continue
        node_type = _text(item.get("type"), 80)
        if not node_type:
            continue
        entry: dict[str, Any] = {"badge": _text(item.get("badge"), 20)}
        for direction in ("inputs", "outputs"):
            raw_ports = item.get(direction)
            if not isinstance(raw_ports, list):
                continue  # 未提供端口信息时视为未知，连线协调保持原样
            ports: list[dict[str, str]] = []
            for port in raw_ports:
                if not isinstance(port, dict):
                    continue
                pid = _text(port.get("id"), 40)
                if pid:
                    ports.append({"id": pid, "kind": _text(port.get("kind"), 60)})
            entry[direction] = ports
        mapping[node_type] = entry
    return mapping


def _accepts_kind(declared: str, kind: str) -> bool:
    return not declared or kind in declared.split("|")


#: 内置多输入模型在其全部命名标量口都接线后才会求值；只接一部分会静默返回空结果。
#: 这里给出每类模型必须“逐口接线”的输入，缺失时在应用前拦下，而不是让画布空转。
MANDATORY_WIRED_INPUTS: dict[str, tuple[str, ...]] = {
    "studyOptim": ("地形", "起点 x", "起点 y", "学习率", "步数"),
    "studyTrajectory": ("SGD", "Momentum"),
}

#: 只产曲线/矩阵、本身不是视图的核心；必须至少接一个下游视图，否则仪器态没有可画的主图。
MANDATORY_VIEW_SINK = {"studyOptim": "studyTrajectory"}


def _check_mandatory_inputs(plan: dict[str, Any], port_map: dict[str, dict[str, Any]]) -> None:
    added_types = {node["ref"]: node["type"] for node in plan["add_nodes"]}
    targets = {(wire["to"], wire["toPort"]) for wire in plan["wires"]}
    for ref, node_type in added_types.items():
        required = MANDATORY_WIRED_INPUTS.get(node_type)
        if not required:
            continue
        declared = {port["id"] for port in (port_map.get(node_type, {}).get("inputs") or [])}
        missing = [port for port in required if (not declared or port in declared) and (ref, port) not in targets]
        if missing:
            label = next((node.get("label") for node in plan["add_nodes"]
                          if node["ref"] == ref and node.get("label")), node_type)
            raise ValueError(
                f"「{label}」({node_type}) 缺少必需输入：{'、'.join(missing)}；"
                "这些标量口必须逐一接线（固定值可用默认参数滑杆），否则整块不会求值"
            )
    # 计算核心必须把结果接到可观测的视图，否则仪器态没有主图可画（空舞台）。
    for ref, node_type in added_types.items():
        sink = MANDATORY_VIEW_SINK.get(node_type)
        if not sink:
            continue
        outgoing = [wire for wire in plan["wires"] if wire["from"] == ref]
        sink_ref = next((wire["to"] for wire in outgoing
                         if added_types.get(wire["to"]) == sink), None)
        if sink_ref is None:
            label = next((node.get("label") for node in plan["add_nodes"]
                          if node["ref"] == ref and node.get("label")), node_type)
            raise ValueError(
                f"「{label}」({node_type}) 的结果没有接到观测视图；请把输出连到 {sink} 等视图，"
                "否则仪器态没有可显示的主图"
            )


def _check_compose_topology(
    plan: dict[str, Any],
    port_map: dict[str, dict[str, Any]],
    existing_nodes: list[dict[str, Any]],
    mode: str,
    repair_orphans: bool = False,
) -> None:
    """计划产出后的三条拓扑自检：无悬空滑杆、无空视图、至少一个可调入口。

    ``repair_orphans`` 用于最后一次重试兜底：直接剔除无出线的悬空滑杆，避免整套编排失败。
    """
    existing_by_id = {
        node_id: item for item in existing_nodes
        if isinstance(item, dict) and (node_id := _text(item.get("id"), 48))
    }
    specs = {node["ref"]: node["rule_spec"] for node in plan["add_nodes"] if "rule_spec" in node}
    added_types = {node["ref"]: node["type"] for node in plan["add_nodes"]}

    def ports_of(ref: str, direction: str) -> list[dict[str, Any]] | None:
        if direction == "inputs" and ref in specs:
            return specs[ref].get("inputs") or []
        if direction == "outputs" and ref in specs:
            return specs[ref].get("outputs") or []
        node_type = added_types.get(ref)
        if node_type and node_type in port_map:
            return port_map[node_type][direction] if direction in port_map[node_type] else None
        if ref in port_map:
            return port_map[ref][direction] if direction in port_map[ref] else None
        existing = existing_by_id.get(ref)
        if existing is not None:
            raw_ports = existing.get(direction)
            return [port for port in raw_ports if isinstance(port, dict)] if isinstance(raw_ports, list) else None
        return None

    def input_ports_of(ref: str) -> list[dict[str, Any]] | None:
        return ports_of(ref, "inputs")

    # 按前端相同的端口回退/类型并集规则协调连线，避免计划看起来接通、落盘时却被过滤。
    reconciled: list[dict[str, str]] = []
    seen_targets: set[tuple[str, str]] = set()
    for wire in plan["wires"]:
        outputs = ports_of(wire["from"], "outputs")
        inputs = ports_of(wire["to"], "inputs")
        if outputs is None or inputs is None:
            reconciled.append(wire)
            continue
        out_port = next((port for port in outputs if port.get("id") == wire["fromPort"]), None)
        if out_port is None:
            out_port = outputs[0] if outputs else None
            if out_port is None:
                continue
            wire = {**wire, "fromPort": out_port["id"]}
        out_kind = out_port.get("kind", "")
        in_port = next((port for port in inputs if port.get("id") == wire["toPort"]), None)
        if in_port is None:
            in_port = next((port for port in inputs
                            if not out_kind or _accepts_kind(port.get("kind", ""), out_kind)), None)
            if in_port is None:
                continue
            wire = {**wire, "toPort": in_port["id"]}
        if out_kind and not _accepts_kind(in_port.get("kind", ""), out_kind):
            continue
        target = (wire["to"], wire["toPort"])
        if target in seen_targets:
            continue
        seen_targets.add(target)
        reconciled.append(wire)
    plan["wires"] = reconciled

    for node in list(plan["add_nodes"]):
        ref, node_type = node["ref"], node["type"]
        label = node.get("label") or specs.get(ref, {}).get("title") or node_type
        outgoing = [wire for wire in plan["wires"] if wire["from"] == ref]
        incoming = [wire for wire in plan["wires"] if wire["to"] == ref]
        if node_type == "slider":
            if not outgoing and repair_orphans:
                plan["add_nodes"] = [item for item in plan["add_nodes"] if item["ref"] != ref]
                continue
            if not outgoing:
                raise ValueError(f"滑杆「{label}」没有任何出线，请把它连到支持标量输入的积木，或移除这个悬空滑杆")
            accepted = False
            for wire in outgoing:
                target_ports = input_ports_of(wire["to"])
                if target_ports is None:
                    accepted = True
                    break
                exact = next((port for port in target_ports if port.get("id") == wire["toPort"]), None)
                candidates = [exact] if exact else target_ports
                if any(_accepts_kind(port.get("kind", ""), "scalar") for port in candidates):
                    accepted = True
                    break
            if not accepted:
                raise ValueError(
                    f"滑杆「{label}」的输出是标量，但目标积木没有可接标量的输入口；"
                    "请改用声明对应命名输入口的 aiRuleBlock，或移除这个悬空滑杆"
                )
        badge = port_map.get(node_type, {}).get("badge", "")
        if (badge == "视图" or node_type in VIEW_NODE_TYPES) and not incoming:
            # 末次重试兜底：模型常多塞一个没接线的“对比舞台”，直接剔除比整单失败更可用。
            if repair_orphans:
                plan["add_nodes"] = [item for item in plan["add_nodes"] if item["ref"] != ref]
                plan["wires"] = [wire for wire in plan["wires"] if wire["from"] != ref and wire["to"] != ref]
                continue
            raise ValueError(f"视图积木「{label}」没有接入任何数据，请连接数据源或移除这个空视图")

    _check_mandatory_inputs(plan, port_map)

    if mode != "compose":
        return
    has_entry = any(
        node["type"] == "slider" or "rule_spec" in node or node["type"] in INTERACTIVE_TYPES
        for node in plan["add_nodes"]
    ) or any(
        item.get("type") in INTERACTIVE_TYPES for item in existing_nodes if isinstance(item, dict)
    )
    if not has_entry:
        raise ValueError("实验缺少可调交互入口：请至少添加一个滑杆，或使用带 controls 的 AI 规则积木")


def normalize_compose_plan(
    raw: Any,
    *,
    allowed_types: set[str],
    existing_ids: set[str],
    allow_forge: bool = True,
) -> dict[str, Any]:
    """清洗并校验 AI 画布编排与自动连线计划；非法时抛 ValueError。"""

    if not isinstance(raw, dict):
        raise ValueError("编排结果必须是 JSON 对象")

    add_nodes: list[dict[str, Any]] = []
    added_refs: set[str] = set()
    specs: dict[str, dict[str, Any]] = {}
    raw_nodes = raw.get("add_nodes")
    for idx, item in enumerate(raw_nodes[:MAX_COMPOSE_ADD_NODES] if isinstance(raw_nodes, list) else []):
        if not isinstance(item, dict):
            continue
        node_type = _text(item.get("type"), 80)
        rule_spec = None
        if node_type == "aiRuleBlock":
            if not allow_forge or not (rule_spec := _normalize_compose_rule_spec(item.get("rule_spec"))):
                continue
        elif node_type not in allowed_types:
            continue
        ref = _text(item.get("ref"), 40) or f"n{idx + 1}"
        if not KEY_RE.fullmatch(ref) or ref in added_refs or ref in existing_ids:
            ref = f"ai_n{idx + 1}"
            while ref in added_refs or ref in existing_ids:
                ref += "_"
        added_refs.add(ref)
        clean_params: dict[str, float] = {}
        raw_params = item.get("params")
        if isinstance(raw_params, dict):
            for k, v in raw_params.items():
                num = _number(v)
                if isinstance(k, str) and KEY_RE.fullmatch(k) and num is not None:
                    clean_params[k] = num
        node_entry: dict[str, Any] = {"ref": ref, "type": node_type}
        if rule_spec:
            specs[ref] = rule_spec
            node_entry["rule_spec"] = rule_spec
        label = _text(item.get("label"), 48)
        if label:
            node_entry["label"] = label
        if clean_params:
            node_entry["params"] = clean_params
        text = _text(item.get("text"), 800)
        if text:
            node_entry["text"] = text
        add_nodes.append(node_entry)

    valid_ids = existing_ids | added_refs
    wires: list[dict[str, str]] = []
    seen_targets: set[tuple[str, str]] = set()
    raw_wires = raw.get("wires")
    for item in raw_wires[:MAX_COMPOSE_WIRES] if isinstance(raw_wires, list) else []:
        if not isinstance(item, dict):
            continue
        frm = _text(item.get("from"), 48)
        to = _text(item.get("to"), 48)
        if not frm or not to or frm == to or frm not in valid_ids or to not in valid_ids:
            continue
        from_port = _text(item.get("fromPort"), 48) or "out"
        to_port = _text(item.get("toPort"), 48) or "in"
        if frm in specs and not any(p["id"] == from_port for p in specs[frm]["outputs"]):
            continue
        if to in specs and not any(p["id"] == to_port for p in specs[to]["inputs"]):
            continue
        if (to, to_port) in seen_targets:
            continue
        seen_targets.add((to, to_port))
        wires.append({
            "from": frm,
            "fromPort": from_port,
            "to": to,
            "toPort": to_port,
        })

    if not add_nodes and not wires:
        raise ValueError("编排结果既未添加有效积木也未生成有效连线")

    result = {
        "title": _text(raw.get("title"), 48) or "AI 编排实验",
        "summary": _text(raw.get("summary"), 200) or "已按需求自动组合并连接积木。",
        "add_nodes": add_nodes,
        "wires": wires,
    }
    via = _text(raw.get("via"), 20)
    if via:
        result["via"] = via
    return result


def _model_selection_catalog_entry(item: dict[str, Any]) -> dict[str, Any]:
    """第一阶段模型识别精简目录项：补充 purpose 与紧凑端口 kind，降低机制误配与端口错接。"""
    is_custom = item.get("source") == "custom" or _text(item.get("type"), 80).startswith("custom:")
    entry: dict[str, Any] = {
        key: item[key] for key in ("type", "title", "badge") if key in item
    }
    purpose = item.get("purpose") or item.get("summary")
    if purpose:
        entry["purpose"] = _text(purpose, 300 if is_custom else 90)
    node_type = _text(item.get("type"), 80)
    capability = BUILTIN_CAPABILITIES.get(node_type)
    if capability is not None and not is_custom:
        entry["supports"] = sorted(capability["mechanisms"])
        entry["wired_controls"] = sorted(capability["controls"])
        entry["capability_note"] = capability["summary"]
    if is_custom:
        entry["source"] = "custom"
    for port_dir in ("inputs", "outputs"):
        raw_ports = item.get(port_dir)
        if not isinstance(raw_ports, list):
            continue
        ports = []
        for port in raw_ports[:MAX_CUSTOM_PORTS]:
            if not isinstance(port, dict) or not _text(port.get("id"), 40):
                continue
            if is_custom:
                ports.append({k: port[k] for k in ("id", "label", "kind") if k in port})
            else:
                ports.append({k: port[k] for k in ("id", "kind") if k in port})
        if ports:
            entry[port_dir] = ports
    return entry


def compose_workshop_canvas(
    prompt: str,
    *,
    mode: str,
    catalog: list[dict[str, Any]],
    existing_nodes: list[dict[str, Any]],
    existing_wires: list[dict[str, Any]],
    allow_forge: bool = True,
    previous_plan: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """根据用户需求与画布现状，调用主力文本模型编排积木并生成端口兼容连线计划。"""

    allowed_types = {
        kind
        for item in catalog
        if isinstance(item, dict) and (kind := _text(item.get("type"), 80))
    }
    port_map = _catalog_port_map(catalog)
    existing_ids = {
        node_id
        for item in existing_nodes
        if isinstance(item, dict) and (node_id := _text(item.get("id"), 48))
    }
    if (
        mode == "compose" and allow_forge and "universalStageView" in allowed_types
        and person_boat.is_standard_request(prompt)
    ):
        model_ref, stage_ref = "personBoat", "personBoatView"
        while model_ref in existing_ids or stage_ref in existing_ids:
            model_ref, stage_ref = model_ref + "_", stage_ref + "_"
        spec = person_boat.rule_spec()
        return normalize_compose_plan({
            "title": spec["title"], "summary": spec["summary"],
            "add_nodes": [
                {"ref": model_ref, "type": "aiRuleBlock", "rule_spec": spec},
                {"ref": stage_ref, "type": "universalStageView"},
            ],
            "wires": [{"from": model_ref, "fromPort": "out", "to": stage_ref, "toPort": "in"}],
        }, allowed_types=allowed_types, existing_ids=existing_ids)

    # 已验收内核命中：直接实例化现成实现与接线，跳过选型/编排/铸造三次模型调用。
    if mode == "compose" and allow_forge and "universalStageView" in allowed_types and not existing_nodes:
        kernel = match_kernel(prompt, existing_ids)
        if kernel is not None:
            kernel_plan, _kernel_id = kernel
            kernel_types = {node["type"] for node in kernel_plan["add_nodes"]}
            try:
                plan = normalize_compose_plan(
                    kernel_plan, allowed_types=allowed_types | kernel_types,
                    existing_ids=existing_ids, allow_forge=allow_forge)
                # 同一套拓扑/必需输入校验，保证内核实例化出的实验可直接运行。
                _check_compose_topology(plan, port_map, existing_nodes, mode, repair_orphans=True)
                return plan
            except ValueError:
                pass  # 内核未通过新校验时回落到常规流程，不影响原有能力

    settings = get_settings()
    if not settings.llm_api_key.strip() or not settings.llm_model.strip() or settings.llm_provider.strip().lower() == "none":
        raise AiRuleUnavailable("未配置主力模型 LLM_API_KEY，无法使用 AI 自动搭实验与连线")
    transport = HttpxTransport()
    stage_started = time.monotonic()
    normalized: dict[str, Any] | None = None
    models: list[dict[str, str]] = []
    selected_types = set(allowed_types)
    selected_existing = {node_id: _text(item.get("type"), 80) for item in existing_nodes
                         if isinstance(item, dict) and (node_id := _text(item.get("id"), 48))}
    previous_nodes = [
        node for node in (previous_plan or {}).get("add_nodes", [])
        if isinstance(node, dict)
    ] if isinstance(previous_plan, dict) and isinstance((previous_plan or {}).get("add_nodes"), list) else []
    previous_forged_refs = {
        ref for node in previous_nodes if isinstance((ref := node.get("ref")), str) and "rule_spec" in node
    }
    previous_refs = {
        ref for node in previous_nodes if isinstance((ref := node.get("ref")), str) and ref
    }
    plan_attempts = 0

    def send(url: str, *, headers: dict[str, str], json_body: dict[str, Any]):
        remaining = float(settings.llm_timeout_s) - (time.monotonic() - stage_started)
        if remaining <= 0:
            raise TimeoutError("AI 编排超时，请缩短描述后重试")
        return transport.post(url, headers=headers, json_body=json_body, timeout=min(float(settings.llm_timeout_s), remaining))

    def select_models(data: dict[str, Any]) -> None:
        raw_models = data.get("models")
        if not isinstance(raw_models, list) or not raw_models:
            raise ValueError("请逐项列出用户要求的核心模型")
        matches: list[dict[str, str]] = []
        for raw in raw_models:
            if not isinstance(raw, dict):
                raise ValueError("每个核心模型必须是 JSON 对象")
            name = _text(raw.get("name"), 48)
            requirement = _text(raw.get("requirement"), 400)
            if not name or not requirement:
                raise ValueError("每个核心模型必须说明名称及必须实现的机制")
            kind = _text(raw.get("catalog_type"), 80)
            node_id = _text(raw.get("existing_id"), 48)
            if (kind and kind not in allowed_types) or (node_id and node_id not in existing_ids) or (kind and node_id):
                raise ValueError(f"「{name}」的匹配必须是实际目录类型或现有积木 id；没有匹配时填 null")
            if kind:
                _reject_incapable_builtin(kind, f"{name} {requirement}")
            elif node_id:
                existing_type = next((_text(item.get("type"), 80) for item in existing_nodes
                                      if isinstance(item, dict) and _text(item.get("id"), 48) == node_id), "")
                _reject_incapable_builtin(existing_type, f"{name} {requirement}", target=node_id)
            matches.append({"name": name, "requirement": requirement, "catalog_type": kind, "existing_id": node_id})
        support = data.get("support_types")
        selected_types.clear()
        selected_types.update(COMPOSE_SUPPORT_TYPES & allowed_types)
        if isinstance(support, list):
            selected_types.update(kind for entry in support if (kind := _text(entry, 80)) in allowed_types)
        selected_types.update(match["catalog_type"] for match in matches if match["catalog_type"])
        models[:] = matches

    def validate_plan(data: dict[str, Any]) -> None:
        nonlocal normalized, plan_attempts
        plan_attempts += 1
        merged_previous = False
        if previous_plan and previous_refs and ADDITIVE_PROMPT_RE.search(prompt):
            raw_nodes = data.get("add_nodes")
            model_refs = {
                node.get("ref") for node in raw_nodes if isinstance(node, dict) and isinstance(node.get("ref"), str)
            } if isinstance(raw_nodes, list) else set()
            if previous_refs - model_refs:
                if plan_attempts < 2:
                    raise ValueError("这是增量修改，必须保留 previous_plan 中未被要求删除的积木并输出完整方案")
                data = _merge_previous_plan(data, previous_plan)
                merged_previous = True
        plan = normalize_compose_plan(data, allowed_types=selected_types, existing_ids=existing_ids,
                                     allow_forge=allow_forge)
        # 增量修改基于已校验的 previous_plan，不再用新的模型识别结果强制重造核心；
        # 端口/拓扑/连线校验仍继续生效。
        if models and not previous_plan:
            refs = data.get("model_refs")
            if not isinstance(refs, list) or len(refs) != len(models) or not all(isinstance(ref, str) for ref in refs):
                raise ValueError("model_refs 必须逐项指向 required_models 中的核心积木")
            additions = {node["ref"]: node for node in plan["add_nodes"]}
            forged_refs = {ref for ref, node in additions.items() if "rule_spec" in node}
            if len(forged_refs - previous_forged_refs) > context["forge_limit"]:
                raise ValueError("每个缺失核心现造一块即可。由核心规则输出图表帧，连接通用舞台展示")
            eligible_ids = additions.keys() | selected_existing.keys()
            if merged_previous:
                eligible_ids |= existing_ids
            if any(wire["from"] not in eligible_ids or wire["to"] not in eligible_ids for wire in plan["wires"]):
                raise ValueError("连线只能使用方案新增的积木或与本实验匹配的现有积木")
            bound_refs: set[str] = set()
            for model, ref in zip(models, refs, strict=True):
                if ref not in eligible_ids and ref == model["catalog_type"]:
                    matching = [node_ref for node_ref, node in additions.items() if node["type"] == ref]
                    if len(matching) == 1:
                        ref = matching[0]
                if ref in bound_refs:
                    raise ValueError("model_refs 中每个独立核心必须指向不同的积木")
                bound_refs.add(ref)
                node = additions.get(ref)
                kind = node["type"] if node else selected_existing.get(ref)
                name = model["name"]
                if model["existing_id"]:
                    if ref != model["existing_id"]:
                        raise ValueError(f"「{name}」必须使用指定的现有积木")
                elif model["catalog_type"]:
                    if kind != model["catalog_type"]:
                        raise ValueError(f"「{name}」必须使用匹配的积木类型 {model['catalog_type']}")
                elif not node or not (spec := node.get("rule_spec")):
                    raise ValueError(f"目录缺少「{name}」；必须现造 aiRuleBlock，不能使用其他实验替代")
                else:
                    outgoing = [wire for wire in plan["wires"] if wire["from"] == ref]
                    if "universalStageView" in selected_types and not outgoing:
                        raise ValueError(f"请将现造的「{name}」输出连到可用的观测积木")
                    description = spec["prompt"]
                    series = [port for port in spec["outputs"] if port["kind"] == "series"]
                    if len(series) > 1 and len(outgoing) == 1 and all(
                        port["kind"] in {"series", "customFrames"} for port in spec["outputs"]
                    ):
                        stage_ref = outgoing[0]["to"]
                        stage_kind = additions.get(stage_ref, {}).get("type") or selected_existing.get(stage_ref)
                        if stage_kind == "universalStageView":
                            # A stage has a single input. Carry all requested lines in the same visual frame.
                            labels = "、".join(port["label"] for port in series)
                            spec["outputs"] = [{"id": "out", "kind": "customFrames", "label": "多曲线实验帧"}]
                            outgoing[0]["fromPort"] = "out"
                            description += f"\n将{labels}画在同一帧的 frames[i].series 中，data.outputs.out 仅写 true。"
                    spec["prompt"] = f"{description}\n必须实现「{name}」：{model['requirement']}。\n用户原始要求：{prompt[:600]}"
            if not forged_refs.issubset(bound_refs | previous_forged_refs):
                raise ValueError("每个现造积木必须对应 required_models 中缺失的核心模型")
        _check_compose_topology(plan, port_map, existing_nodes, mode, repair_orphans=plan_attempts >= 2)
        normalized = plan

    context = {
        "mode": "wire_existing" if mode == "wire_existing" else "compose",
        "prompt": prompt[:2000],
        "existing_nodes": existing_nodes[:40],
        "existing_wires": existing_wires[:60],
        "catalog": catalog[:130],
        "forge_limit": MAX_COMPOSE_ADD_NODES if allow_forge else 0,
    }
    if isinstance(previous_plan, dict) and previous_plan:
        raw_nodes = previous_plan.get("add_nodes")
        raw_wires = previous_plan.get("wires")
        context["previous_plan"] = {
            "title": _text(previous_plan.get("title"), 48),
            "summary": _text(previous_plan.get("summary"), 200),
            "add_nodes": [node for node in raw_nodes[:MAX_COMPOSE_ADD_NODES] if isinstance(node, dict)]
            if isinstance(raw_nodes, list) else [],
            "wires": [wire for wire in raw_wires[:MAX_COMPOSE_WIRES] if isinstance(wire, dict)]
            if isinstance(raw_wires, list) else [],
        }

    def complete(system_prompt: str, payload: dict[str, Any], validator, *, max_tokens: int) -> None:
        nonlocal stage_started
        stage_started = time.monotonic()
        complete_json(
            base_url=settings.llm_base_url, api_key=settings.llm_api_key, send=send,
            response_model=JsonObject, validator=validator, max_retries=1,
            model=settings.llm_model, temperature=0.2, max_tokens=max_tokens,
            **({"extra_body": {"thinking": {"type": "disabled"}}}
               if settings.llm_provider.strip().lower() == "maas" else {}),
            messages=[{"role": "system", "content": system_prompt},
                      {"role": "user", "content": json.dumps(payload, ensure_ascii=False)}],
        )

    try:
        if mode == "compose":
            complete(COMPOSE_MODEL_PROMPT, {
                "prompt": context["prompt"], "existing_nodes": context["existing_nodes"],
                "catalog": [_model_selection_catalog_entry(item)
                            for item in context["catalog"] if isinstance(item, dict)],
            }, select_models, max_tokens=1400)
            if previous_nodes:
                for node in previous_nodes:
                    previous_type = _text(node.get("type"), 80)
                    if previous_type in allowed_types:
                        selected_types.add(previous_type)
            missing = [model["name"] for model in models if not (model["catalog_type"] or model["existing_id"])]
            if missing and not allow_forge:
                raise AiRuleUnavailable(f"目录缺少「{'、'.join(missing)}」，请允许现造积木后重试")
            exact_ids = {model["existing_id"] for model in models if model["existing_id"]}
            selected_existing = {key: kind for key, kind in selected_existing.items()
                                 if key in exact_ids or kind in selected_types}
            context["required_models"] = models
            context["forge_limit"] = len(missing)
            context["catalog"] = [item for item in context["catalog"]
                                  if isinstance(item, dict) and _text(item.get("type"), 80) in selected_types]
            context["existing_nodes"] = [item for item in context["existing_nodes"]
                                         if isinstance(item, dict) and _text(item.get("id"), 48) in selected_existing]
            context["existing_wires"] = [wire for wire in context["existing_wires"]
                                         if isinstance(wire, dict) and _text(wire.get("from"), 48) in selected_existing
                                         and _text(wire.get("to"), 48) in selected_existing]
        complete(COMPOSE_SYSTEM_PROMPT, context, validate_plan, max_tokens=2500)
    except AiRuleUnavailable:
        raise
    except Exception as exc:  # noqa: BLE001
        kind = type(exc).__name__
        if isinstance(exc, TimeoutError) or "Timeout" in kind:
            message = "模型调用超时，请稍后重试"
        elif "Connection" in kind or "Connect" in kind:
            message = "模型连接失败，请检查后端 LLM_BASE_URL 与网络"
        elif isinstance(exc, ValidationError):
            detail = exc.errors(include_input=False, include_url=False, include_context=False)[0]
            message = detail["msg"].removeprefix("Value error, ")[:300]
        else:
            message = str(exc).splitlines()[0][:300] if str(exc) else kind
        # 末次兜底：模型多次不守规矩（错配内置块/忘记现造）时，确定性现造骨架而非整单失败。
        # 仅在校验类失败且已识别出必需核心、允许现造时启用；网络/超时仍如实报错。
        if models and allow_forge and mode == "compose" and "Connection" not in kind and "Connect" not in kind:
            skeleton = _forge_skeleton_plan(models, existing_ids, prompt, allow_forge)
            if skeleton is not None:
                # 骨架可能用到通用目录里没被选中的视图类型（如 studyTrajectory）；这些由后端生成，可信。
                skeleton_types = {node["type"] for node in skeleton["add_nodes"]}
                try:
                    plan = normalize_compose_plan(
                        skeleton, allowed_types=allowed_types | skeleton_types,
                        existing_ids=existing_ids, allow_forge=allow_forge)
                    # 骨架是"正确形状"的兜底，仍要过同一条拓扑/必需输入校验，避免把不可运行的实验交给前端。
                    _check_compose_topology(plan, port_map, existing_nodes, mode, repair_orphans=True)
                    return plan
                except ValueError:
                    pass
        raise AiRuleUnavailable(f"AI 编排实验失败：{message}") from exc
    if normalized is None:
        raise AiRuleUnavailable("AI 编排实验失败：模型未返回有效编排方案")
    return normalized


__all__ = [
    "AiRuleUnavailable",
    "compose_workshop_canvas",
    "fuse_ai_rule",
    "generate_ai_rule",
    "normalize_compose_plan",
    "normalize_rule_payload",
    "summarize_composite",
]
