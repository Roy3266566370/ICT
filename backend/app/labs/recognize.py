"""定象坊计算机 408 本地确定性识别与求解调度器。

只承接当前现役的 408 四科内核（数据结构与算法、计算机组成原理、操作系统、计算机网络），
供 ``POST /api/v1/labs/408/evaluate`` 与相关回归测试使用。
历史非 408 求解器已完整归档至外部归档目录。
"""

from __future__ import annotations

import re
from typing import Any, Mapping, Sequence

from .expr import ExprError

SUBJECT_LABELS: dict[str, str] = {
    "algorithm": "数据结构与算法",
    "operating_system": "操作系统",
    "computer_organization": "计算机组成原理",
    "computer_network": "计算机网络",
    "unknown": "待选择",
}

_NUMBER_MARKER = re.compile(
    r"^\s*(?:第\s*[0-9一二三四五六七八九十]+\s*题|\(?[0-9]{1,2}\)?[、.．:：\s])"
)
_NODE = r"[A-Za-z0-9_\u4e00-\u9fa5]{1,10}"
_GRAPH_ROLE_WORDS = r"(?:有向边|无向边|边|结点|节点|顶点)"


class SolveError(ValueError):
    """408 本地确定性求解失败。"""


def _condition(
    key: str,
    label: str,
    value: Any,
    *,
    kind: str = "text",
    provenance: str = "original",
    source: Mapping[str, Any] | None = None,
    editable: bool = True,
    options: Sequence[Any] | None = None,
    note: str | None = None,
) -> dict[str, Any]:
    item: dict[str, Any] = {
        "key": key,
        "label": label,
        "value": value,
        "kind": kind,
        "provenance": provenance,
        "editable": editable,
        "source": dict(source or {}),
    }
    if options is not None:
        item["options"] = list(options)
    if note:
        item["note"] = note
    return item


def _ambiguity(
    ambiguity_id: str,
    field: str,
    question: str,
    *,
    severity: str = "blocking",
    options: Sequence[Mapping[str, Any]] | None = None,
) -> dict[str, Any]:
    return {
        "id": ambiguity_id,
        "field": field,
        "question": question,
        "severity": severity,
        "resolved": False,
        "options": [dict(opt) for opt in (options or [])],
    }


def _normalize_graph_text(text: str) -> str:
    return re.sub(rf"(?<![A-Za-z0-9]){_GRAPH_ROLE_WORDS}(?=[A-Za-z0-9])", "", text)


def _parse_edges(text: str) -> tuple[list[dict[str, str]], bool]:
    normalized = _normalize_graph_text(text)
    edges: list[dict[str, str]] = []
    seen: set[tuple[str, str]] = set()
    directed = bool(re.search(r"有向|directed|->|→|—>", normalized))

    def add(left: str, right: str) -> None:
        left, right = left.strip(), right.strip()
        if not left or not right or left == right:
            return
        key = (left, right)
        if key in seen:
            return
        seen.add(key)
        edges.append({"from": left, "to": right})

    for match in re.finditer(rf"({_NODE})\s*(?:->|→|—>|-->)\s*({_NODE})", normalized):
        add(match.group(1), match.group(2))
    for match in re.finditer(rf"({_NODE})\s*[-–—]\s*({_NODE})", normalized):
        if re.search(r"\d", match.group(1) + match.group(2)):
            continue
        add(match.group(1), match.group(2))
    for match in re.finditer(rf"(?m)^\s*({_NODE})\s*[:：]\s*([^\n]+)$", normalized):
        left, rest = match.group(1), match.group(2)
        if not re.search(r"[,，、\s]", rest):
            continue
        for token in re.split(r"[,，、\s]+", rest):
            if re.fullmatch(_NODE, token):
                add(left, token)
    return edges, directed


def _sort_node_ids(node_ids: Sequence[str]) -> list[str]:
    unique = set(node_ids)
    if unique and all(item.isdigit() for item in unique):
        return sorted(unique, key=lambda item: (int(item), item))
    return sorted(unique)


def _bfs_trace(model: Mapping[str, Any], start: str) -> dict[str, Any]:
    nodes = [str(item.get("id")) for item in model.get("nodes") or []]
    if start not in nodes:
        raise SolveError(f"起点 {start} 不在图中")
    adjacency: dict[str, list[str]] = {node: [] for node in nodes}
    for edge in model.get("edges") or []:
        src, dst = str(edge.get("from")), str(edge.get("to"))
        if src not in adjacency or dst not in adjacency:
            continue
        adjacency[src].append(dst)
        if not model.get("directed"):
            adjacency[dst].append(src)
    for node in adjacency:
        adjacency[node] = _sort_node_ids(adjacency[node])
    queue = [start]
    visited = {start}
    order: list[str] = []
    while queue:
        current = queue.pop(0)
        order.append(current)
        for neighbor in adjacency[current]:
            if neighbor not in visited:
                visited.add(neighbor)
                queue.append(neighbor)
    return {"order": order}


def _dfs_trace(model: Mapping[str, Any], start: str) -> dict[str, Any]:
    nodes = [str(item.get("id")) for item in model.get("nodes") or []]
    if start not in nodes:
        raise SolveError(f"起点 {start} 不在图中")
    adjacency: dict[str, list[str]] = {node: [] for node in nodes}
    for edge in model.get("edges") or []:
        src, dst = str(edge.get("from")), str(edge.get("to"))
        if src not in adjacency or dst not in adjacency:
            continue
        adjacency[src].append(dst)
        if not model.get("directed"):
            adjacency[dst].append(src)
    for node in adjacency:
        adjacency[node] = _sort_node_ids(adjacency[node])
    stack = [start]
    visited: set[str] = set()
    order: list[str] = []
    while stack:
        current = stack[-1]
        if current not in visited:
            visited.add(current)
            order.append(current)
        pushed = False
        for neighbor in adjacency[current]:
            if neighbor not in visited and neighbor not in stack:
                stack.append(neighbor)
                pushed = True
                break
        if not pushed:
            stack.pop()
    return {"order": order}


def _algorithm_model(
    text: str,
    source: Mapping[str, Any],
    overrides: Mapping[str, Any],
) -> dict[str, Any]:
    from .data_structures import build_ds_problem
    from .heap import build_heap

    heap = build_heap(text, source, {**dict(overrides.get("condition_values") or {}), **overrides})
    if heap is not None:
        return heap
    if not overrides.get("nodes") and not overrides.get("edges"):
        ds = build_ds_problem(text, source, overrides)
        if ds is not None:
            return ds

    edges, directed = _parse_edges(text)
    if overrides.get("edges"):
        edges = [dict(item) for item in overrides["edges"]]
    start = str(overrides.get("start") or "").strip() or None
    start_match = None
    if not start:
        plain_text = _normalize_graph_text(text)
        node_token = r"[A-Za-z0-9_\u4e00-\u9fa5]{1,10}"
        for pattern in (
            rf"(?:起点|起始节点|起始结点|起始顶点|开始节点|开始结点|源点|出发点)\s*(?:编号|代号)?\s*(?:为|是|[:：])?\s*({node_token})",
            rf"从\s*({node_token})\s*(?:出发|开始)",
            rf"以\s*({node_token})\s*(?:为|作为)?\s*(?:起点|源点|起始)",
            rf"\bstart\b\s*[:：=]?\s*({node_token})",
        ):
            start_match = re.search(pattern, plain_text, flags=re.I)
            if start_match:
                break
        if start_match:
            start = start_match.group(1)

    dfs_requested = bool(re.search(r"深度优先|(?<![A-Za-z])dfs(?![A-Za-z])", text, flags=re.I))
    algorithm = "dfs" if dfs_requested else "bfs"
    algorithm_name = "DFS" if dfs_requested else "BFS"
    teaching = False
    ambiguities: list[dict[str, Any]] = []
    if not edges:
        teaching = True
        edges = [
            {"from": "A", "to": "B"},
            {"from": "A", "to": "C"},
            {"from": "B", "to": "D"},
            {"from": "C", "to": "D"},
            {"from": "D", "to": "E"},
        ]
        ambiguities.append(
            _ambiguity(
                "graph",
                "graph",
                "没有识别到图的边。可先核对图中连接关系，或使用明确标注的教学图继续。",
                options=[{"value": "use_example", "label": "使用教学图 A-B, A-C, B-D, C-D, D-E"}],
            )
        )
    nodes: list[str] = []
    for edge in edges:
        for key in ("from", "to"):
            if edge[key] not in nodes:
                nodes.append(edge[key])
    nodes = nodes[:20]
    if start and start not in nodes:
        suffix_hits = [node for node in nodes if start.endswith(node)]
        if suffix_hits:
            start = max(suffix_hits, key=len)
    if not start or start not in nodes:
        start = nodes[0] if nodes else "A"
        if not teaching:
            ambiguities.append(
                _ambiguity(
                    "start",
                    "start",
                    f"没有明确识别出起点。请选择 {algorithm_name} 的起始节点。",
                    options=[{"value": node, "label": f"从 {node} 开始"} for node in nodes[:6]],
                )
            )
    conditions = [
        _condition(
            "graph", "图的边", "；".join(f"{item['from']}→{item['to']}" for item in edges),
            kind="text", provenance="teaching" if teaching else "original", source=source, editable=False,
        ),
        _condition(
            "directed", "有向图", directed, kind="boolean",
            provenance="original" if directed else "inferred", source=source, editable=False,
        ),
        _condition(
            "start", "起点", start, kind="text",
            provenance="original" if start_match else "supplement", source=source, options=nodes[:8],
        ),
    ]
    model = {
        "engine": "dfs_v1" if dfs_requested else "bfs_v1",
        "subject": "algorithm",
        "algorithm": algorithm,
        "nodes": [{"id": node, "label": node} for node in nodes],
        "edges": edges,
        "directed": directed,
        "start": start,
        "teaching": teaching,
        "defaults": {"start": start},
        "params": [],
    }
    return {"model": model, "conditions": conditions, "formulas": [], "ambiguities": ambiguities, "recognized": True}


def _operating_system_model(text: str, source: Mapping[str, Any], overrides: Mapping[str, Any]) -> dict[str, Any]:
    from .opsys import build_os

    return build_os(text, source, overrides)


def _computer_organization_model(text: str, source: Mapping[str, Any], overrides: Mapping[str, Any]) -> dict[str, Any]:
    from .comp_org import build_comp_org

    return build_comp_org(text, source, overrides)


def _computer_network_model(text: str, source: Mapping[str, Any], overrides: Mapping[str, Any]) -> dict[str, Any]:
    from .computer_network import build_network

    return build_network(text, source, overrides)


BUILDERS = {
    "algorithm": _algorithm_model,
    "operating_system": _operating_system_model,
    "computer_organization": _computer_organization_model,
    "computer_network": _computer_network_model,
}


def _unknown_model(text: str, source: Mapping[str, Any], overrides: Mapping[str, Any]) -> dict[str, Any]:
    _ = (text, source, overrides)
    return {
        "model": {"subject": "unknown", "engine": "unsupported_v1", "defaults": {}, "params": [], "teaching": False},
        "conditions": [],
        "formulas": [],
        "recognized": False,
        "ambiguities": [
            _ambiguity(
                "subject",
                "subject",
                "当前仅支持计算机 408 四科（数据结构与算法、计算机组成原理、操作系统、计算机网络）的本地确定性评测。",
                options=[],
            )
        ],
    }


def _title_from(text: str, number: str | None) -> str:
    for line in text.splitlines():
        compact = re.sub(r"\s+", " ", line).strip()
        if len(compact) < 4:
            continue
        compact = _NUMBER_MARKER.sub("", compact).strip()
        if len(compact) > 48:
            compact = compact[:47] + "…"
        return f"第 {number} 题 · {compact}" if number else compact
    return "未命名题目"


def build_problem(
    text: str,
    *,
    number: str | None = None,
    pages: Sequence[Mapping[str, Any]] | None = None,
    files: Sequence[Mapping[str, Any]] | None = None,
    subject_hint: str | None = None,
    title_override: str | None = None,
    overrides: Mapping[str, Any] | None = None,
    problem_index: int = 1,
) -> dict[str, Any]:
    """把一道 408 题目原文编译成可执行模型与条件结构。"""

    _ = (pages, files)
    override_values: dict[str, Any] = dict(overrides or {})
    source = {"file_id": None, "page": 1, "excerpt": text[:220]}
    subject = str(override_values.get("subject") or subject_hint or "unknown")
    if subject not in BUILDERS:
        subject = "unknown"
    built = BUILDERS.get(subject, _unknown_model)(text, source, override_values)
    model = built["model"]
    ambiguities = list(built.get("ambiguities") or [])
    blocking = [item for item in ambiguities if item.get("severity") == "blocking" and not item.get("resolved")]
    status = "ready" if not blocking else "needs_review"
    if subject not in BUILDERS:
        status = "unsupported"
    elif subject == "computer_network" and model.get("engine") == "net_unknown_v1":
        status = "unsupported"

    built_title = str(built.get("title") or "").strip()
    if title_override:
        title = title_override
    elif built_title:
        title = f"第 {number} 题 · {built_title}" if number else built_title
    else:
        title = _title_from(text, number)

    return {
        "problem_id": f"prb_{problem_index}",
        "number": number,
        "title": title,
        "text": text.strip(),
        "subject": subject,
        "subject_label": SUBJECT_LABELS.get(subject, SUBJECT_LABELS["unknown"]),
        "confidence": 1.0 if subject in BUILDERS else 0.0,
        "status": status,
        "source": {
            "page_from": 1,
            "page_to": 1,
            "file_names": [],
            "label": "text",
            "excerpt": re.sub(r"\s+", " ", text).strip()[:260],
        },
        "source_pages": [],
        "recognition": {
            "method": "text",
            "raw_text": text.strip(),
            "ocr_empty": False,
            "conditions": built.get("conditions") or [],
            "ambiguities": ambiguities,
            "formulas": built.get("formulas") or [],
            "recognized_subject": subject,
            "ai_used": False,
        },
        "model": model,
    }


def _solve_408_model(model: Mapping[str, Any]) -> dict[str, Any]:
    subject = str(model.get("subject") or "")
    if subject == "algorithm":
        engine = str(model.get("engine") or "")
        if engine == "heap_v1":
            from .heap import solve_heap

            return solve_heap(model)
        if engine.startswith("ds_"):
            from .data_structures import solve_ds

            return solve_ds(model)
        start = str((model.get("defaults") or {}).get("start") or model.get("start") or "")
        if engine == "dfs_v1":
            trace = _dfs_trace(model, start)
            return {
                "summary": "DFS 沿路径走到底再回溯；访问顺序来自确定性轨迹。",
                "answer": " → ".join(trace["order"]),
                "answer_order": trace["order"],
                "steps": [],
                "conditions": ["DFS 执行规则：邻居按节点编号升序。"],
                "limitations": [],
            }
        trace = _bfs_trace(model, start)
        return {
            "summary": "BFS 按队列规则逐层扩展；访问顺序来自确定性轨迹。",
            "answer": " → ".join(trace["order"]),
            "answer_order": trace["order"],
            "steps": [],
            "conditions": ["BFS 执行规则：邻居按节点编号升序。"],
            "limitations": [],
        }
    if subject == "operating_system":
        from .opsys import solve_os

        try:
            return solve_os(model)
        except ValueError as exc:
            raise SolveError(str(exc)) from exc
    if subject == "computer_organization":
        from .comp_org import solve_comp_org

        try:
            return solve_comp_org(model)
        except ValueError as exc:
            raise SolveError(str(exc)) from exc
    if subject == "computer_network":
        from .computer_network import solve_network

        try:
            return solve_network(model)
        except ValueError as exc:
            raise SolveError(str(exc)) from exc
    raise SolveError(f"暂不支持的 408 科目：{subject}")


def _attach_solution(problem: dict[str, Any]) -> None:
    if problem.get("status") in ("pending_ai", "unsupported") or problem.get("model", {}).get("engine") == "unsupported_v1":
        problem["solution"] = {"answer": "", "summary": "当前题目超出本地 408 内核范围。", "steps": [], "limitations": []}
        return
    if any(
        item.get("severity") == "blocking" and not item.get("resolved")
        for item in problem["recognition"]["ambiguities"]
    ):
        problem["status"] = "needs_review"
        problem["solution"] = {"answer": "", "summary": "请先补充题目必要条件后再计算。", "steps": [], "limitations": []}
        return
    try:
        solution = _solve_408_model(problem["model"])
        problem["solution"] = solution
        unfinished = (
            solution.get("solution_complete") is False
            or solution.get("solution_status") in ("incomplete", "undetermined", "divergent", "unsupported", "undefined")
        )
        if unfinished:
            problem["status"] = "needs_review"
            reason = (
                solution.get("incomplete_reason")
                or solution.get("reason")
                or solution.get("summary")
                or "当前结果尚未完成，不能自动判分。"
            )
            problem["recognition"]["ambiguities"] = [
                item for item in problem["recognition"]["ambiguities"]
                if item.get("id") != "solution_incomplete"
            ]
            problem["recognition"]["ambiguities"].append(
                _ambiguity("solution_incomplete", "solution", str(reason), options=[])
            )
    except (SolveError, ValueError, TypeError, ExprError, ArithmeticError) as exc:
        problem["solution"] = {
            "answer": "",
            "summary": "请先核对题目条件后重新计算。",
            "steps": [],
            "limitations": [str(exc)],
        }
        problem["status"] = "needs_review"
        problem["recognition"]["ambiguities"].append(
            _ambiguity("solution", "solution", f"当前条件暂时不能求解：{exc}。", options=[])
        )


__all__ = ["SUBJECT_LABELS", "SolveError", "_attach_solution", "build_problem"]
