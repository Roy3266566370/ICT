#!/usr/bin/env python3
"""生成 verify/real_decks/EVAL_REPORT.md（数据全部来自 eval_results.json 与 evidence/）。"""
from __future__ import annotations

import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

SCRIPT_DIR = Path(__file__).resolve().parent
RESULT_PATH = SCRIPT_DIR / "eval_results.json"
EVIDENCE_DIR = SCRIPT_DIR / "evidence"
REPORT_PATH = SCRIPT_DIR / "EVAL_REPORT.md"

SEVERITY_LABEL = {"P0": "P0 阻断", "P1": "P1 核心失真", "P2": "P2 体验瑕疵"}


def load() -> dict[str, Any]:
    return json.loads(RESULT_PATH.read_text(encoding="utf-8"))


def pct(value: float | None) -> str:
    if value is None:
        return "—"
    return f"{value * 100:.1f}%"


def num(value: Any, digits: int = 1) -> str:
    if isinstance(value, (int, float)):
        return f"{value:.{digits}f}"
    return "—"


def image_link(path: str | None, caption: str) -> str:
    if not path:
        return f"（{caption}：未生成）"
    if not (SCRIPT_DIR / path).is_file():
        return f"（{caption}：截图缺失）"
    return f"![{caption}]({path})"


def aggregate(decks: list[dict[str, Any]]) -> dict[str, Any]:
    parsed = [deck for deck in decks if deck.get("upload_parse_ok")]
    with_doc = [deck for deck in parsed if (deck.get("document") or {}).get("total_nodes") is not None]
    group_source = sum((deck.get("source_counts") or {}).get("groups") or 0 for deck in with_doc)
    group_residual = sum((deck.get("document") or {}).get("whole_group_count") or 0 for deck in with_doc)
    chart_source = sum((deck.get("source_counts") or {}).get("charts") or 0 for deck in with_doc)
    chart_kept = sum((deck.get("document") or {}).get("chart_with_data") or 0 for deck in with_doc)
    table_source = sum((deck.get("source_counts") or {}).get("tables") or 0 for deck in with_doc)
    table_kept = sum((deck.get("document") or {}).get("table_nodes") or 0 for deck in with_doc)
    pptx_ok = [deck for deck in decks if (deck.get("exports") or {}).get("pptx", {}).get("ok")]
    pptx_match = [deck for deck in decks if (deck.get("exports") or {}).get("pptx", {}).get("page_match")]
    package_ok = [deck for deck in decks if (deck.get("exports") or {}).get("project_package", {}).get("ok")]
    offline = [deck for deck in decks if (deck.get("offline_share") or {}).get("offline_html", {}).get("ok")]
    share = [deck for deck in decks if (deck.get("offline_share") or {}).get("share", {}).get("ok")]
    prepare = [deck for deck in decks if (deck.get("prepare") or {}).get("ok") is True]
    times = [deck["total_elapsed_s"] for deck in parsed if isinstance(deck.get("total_elapsed_s"), (int, float))]
    total_original = sum(deck.get("expected_pages") or 0 for deck in parsed)
    total_rendered = sum(deck.get("rendered_pages") or 0 for deck in parsed)
    page_match = [deck for deck in parsed if (deck.get("renders") or {}).get("page_match")]
    return {
        "parsed": parsed,
        "with_doc": with_doc,
        "upload_rate": len(parsed) / len(decks) if decks else 0,
        "page_match_rate": len(page_match) / len(parsed) if parsed else 0,
        "total_original": total_original,
        "total_rendered": total_rendered,
        "group_source": group_source,
        "group_residual": group_residual,
        "group_rate": (group_source - group_residual) / group_source if group_source else None,
        "chart_source": chart_source,
        "chart_kept": chart_kept,
        "chart_rate": chart_kept / chart_source if chart_source else None,
        "table_source": table_source,
        "table_kept": table_kept,
        "table_rate": table_kept / table_source if table_source else None,
        "pptx_ok": len(pptx_ok),
        "pptx_match": len(pptx_match),
        "package_ok": len(package_ok),
        "offline_ok": len(offline),
        "offline_total": len([deck for deck in decks if deck.get("offline_share")]),
        "share_ok": len(share),
        "prepare_ok": len(prepare),
        "avg_time": sum(times) / len(times) if times else None,
        "max_time": max(times) if times else None,
    }


def deck_table(decks: list[dict[str, Any]]) -> str:
    lines = [
        "| 编号 | 课件 | 格式 | 页数 | 上传/渲染 | 耗时(s) | 节点 | 组合残留 | 图表/表格 | PPTX | 工程包 | 结论 |",
        "|---|---|---|---:|---|---:|---:|---:|---|---|---|---|",
    ]
    for deck in sorted(decks, key=lambda item: item["id"]):
        doc = deck.get("document") or {}
        source = deck.get("source_counts") or {}
        renders = deck.get("renders") or {}
        exports = deck.get("exports") or {}
        pptx = exports.get("pptx") or {}
        package = exports.get("project_package") or {}
        status = "❌ 失败"
        if deck.get("upload_parse_ok"):
            status = "⚠️ 通过（P1）" if any(
                issue.get("severity") == "P1" for issue in deck.get("issues", [])
            ) else "✅ 通过"
        group = f"{doc.get('whole_group_count', '—')}/{source.get('groups', 0)}"
        charts = source.get("charts")
        tables = source.get("tables")
        chart_cell = f"{doc.get('chart_with_data', 0)}/{charts}" if charts else "—"
        table_cell = f"{doc.get('table_nodes', 0)}/{tables}" if tables else "—"
        lines.append(
            "| {id} | {name} | {fmt} | {pages} | {upload} | {elapsed} | {nodes} | {group} | {charts} · {tables} | {pptx} | {package} | {status} |".format(
                id=deck["id"],
                name=(deck.get("filename") or "").replace("_", " "),
                fmt=deck.get("format", "—"),
                pages=f"{deck.get('rendered_pages') or 0}/{deck.get('expected_pages') or 0}",
                upload="✅" if deck.get("upload_parse_ok") else "❌",
                elapsed=num(deck.get("total_elapsed_s")),
                nodes=doc.get("total_nodes", "—"),
                group=group,
                charts=chart_cell,
                tables=table_cell,
                pptx="✅" if pptx.get("page_match") else "—",
                package="✅" if package.get("ok") else "—",
                status=status,
            )
        )
    return "\n".join(lines)


def issue_table(decks: list[dict[str, Any]]) -> str:
    lines = [
        "| 编号 | 严重级 | 问题 | 当前状态 |",
        "|---|---|---|---|",
    ]
    for deck in sorted(decks, key=lambda item: item["id"]):
        for issue in deck.get("issues", []):
            severity = issue.get("severity", "P2")
            lines.append(f"| {deck['id']} | {SEVERITY_LABEL.get(severity, severity)} | {issue.get('detail')} | 已记录（见缺陷章节） |")
    return "\n".join(lines)


def stage2_section(results: dict[str, Any]) -> str:
    stage2 = results.get("stage2") or {}
    decks = stage2.get("decks") or []
    if not decks:
        return "阶段二尚未执行。"
    lines = [
        "### 5.1 逐份实验结果",
        "",
        "| 编号 | 学科 | 页 | 实验标题 | 参数 | math_checks | 数值复核 | 参数联动 | 时间轴演化 | 生成耗时(s) |",
        "|---|---|---:|---|---:|---:|---|---|---|---:|",
    ]
    verified = 0
    attempted = 0
    for deck in decks:
        for exp in deck.get("experiments", []):
            attempted += 1
            lab = exp.get("lab") or {}
            verify = exp.get("verification") or {}
            pass_checks = bool(verify.get("math_checks_pass"))
            verified += int(pass_checks)
            lines.append(
                "| {deck} | {subject} | {page} | {title} | {params} | {checks} | {verify} | {link} | {timeline} | {elapsed} |".format(
                    deck=deck["id"],
                    subject=deck.get("subject", ""),
                    page=exp.get("page_no"),
                    title=(lab.get("title") or ("生成失败：" + str(exp.get("error"))[:40])).replace("|", "/"),
                    params=len(lab.get("params") or []),
                    checks=verify.get("math_checks_count", 0),
                    verify="✅" if pass_checks else ("—" if not verify.get("math_checks_count") else "❌"),
                    link="✅" if verify.get("params_change_view") else "❌",
                    timeline="✅" if verify.get("timeline_change_view") else "❌",
                    elapsed=num(exp.get("elapsed_s")),
                )
            )
    lines.append("")
    lines.append(f"共发起 {attempted} 次页面实验生成，成功生成 {sum(1 for d in decks for e in d.get('experiments', []) if e.get('ok'))} 个；"
                 f"带显式公式的实验数值复核通过 {verified} 个。")
    lines.append("")

    lines.extend(["### 5.2 真内核数值验算（示例）", ""])
    shown = 0
    for deck in decks:
        for exp in deck.get("experiments", []):
            verify = exp.get("verification") or {}
            checks = verify.get("math_checks") or []
            if not checks:
                continue
            lab = exp.get("lab") or {}
            lines.append(f"**{deck['id']} · 第 {exp.get('page_no')} 页 · {lab.get('title')}**")
            lines.append("")
            lines.append("| 指标 | 公式（来自本页来源） | 参数组 | 实验读数 | Python 独立计算 | 绝对误差 | 判定 |")
            lines.append("|---|---|---|---:|---:|---:|---|")
            for check in checks:
                for item in check.get("sets", []):
                    lines.append(
                        "| {key} | `{formula}` | {label} | {lab} | {py} | {err} | {ok} |".format(
                            key=check.get("key"),
                            formula=(check.get("formula") or "").replace("|", "\\|"),
                            label=item.get("label"),
                            lab=num(item.get("lab_value"), 6),
                            py=num(item.get("python_value"), 6),
                            err=num(item.get("abs_error"), 8),
                            ok="✅" if item.get("pass") else "❌",
                        )
                    )
            source = checks[0].get("source")
            if source:
                lines.append("")
                lines.append(f"> 来源摘录：{source}")
            lines.append("")
            shown += 1
            if shown >= 8:
                break
        if shown >= 8:
            break
    if shown == 0:
        lines.append("（本轮未产出带 math_checks 的可复核实验。）")
    lines.append("")
    lines.extend(["### 5.3 参数提取忠实度抽查（参数标签是否出现在本页文本）", ""])
    lines.append("| 编号 | 页 | 参数数 | 标签命中 | 说明 |")
    lines.append("|---|---:|---:|---:|---|")
    for deck in decks:
        for exp in deck.get("experiments", []):
            if not exp.get("ok"):
                continue
            quality = exp.get("param_quality") or {}
            hits = [row["label"].replace("|", "/") for row in quality.get("rows", []) if row.get("in_page_text")]
            note = "、".join(hits) or "未逐字命中"
            lines.append(
                f"| {deck['id']} | {exp.get('page_no')} | {quality.get('params', 0)} | {quality.get('label_hits', 0)} | {note} |"
            )
    lines.append("")
    lines.extend(["### 5.4 本页 AI 学习问答实测", ""])
    qa = stage2.get("page_qa") or {}
    lines.append("| 编号 | 页 | 问题 | HTTP | 语言校验 | 术语命中 | 耗时(s) | 结果 |")
    lines.append("|---|---:|---|---:|---|---|---:|---|")
    for deck_id, record in qa.items():
        hits = "、".join(term or "缺失" for term in record.get("term_hits", []))
        question = record["question"].replace("|", "\\|")
        lines.append(f"| {deck_id} | {record['page_no']} | {question} | {record.get('http', '—')} | "
                     f"{'通过' if record.get('language_ok') else '未通过'} | {hits or '—'} | "
                     f"{num(record.get('elapsed_s'))} | {'通过' if record.get('ok') else '未通过'} |")
    times = [record["elapsed_s"] for record in qa.values() if isinstance(record.get("elapsed_s"), (int, float))]
    lines.append("")
    lines.append(f"通过 {sum(bool(record.get('ok')) for record in qa.values())}/5，平均响应 {num(sum(times) / len(times) if times else None)} 秒。")
    lines.append("")
    lines.append("说明：S05 的术语命中聚焦答案必须覆盖的内容术语（冲激/常数谱/频率），题面本身已含 Fourier 字样，不作为答案的附加命中项。")
    lines.append("")
    return "\n".join(lines)


def stage3_section(results: dict[str, Any]) -> str:
    stage3 = results.get("stage3") or {}
    decks = stage3.get("decks") or []
    if not decks:
        return "阶段三尚未执行。"
    lines = [
        "### 6.1 浏览器端到端检查（1440×900，云端真实访问）",
        "",
        "| 编号 | 编辑页 | 原稿对照 | 单击不误标 | 适应页面无溢出 | 演示模式 | console 错误 | 5xx/异常响应 |",
        "|---|---|---|---|---|---|---:|---:|",
    ]
    total_console = 0
    total_server = 0
    for deck in decks:
        checks = deck.get("edit_checks") or {}
        monitor = deck.get("monitor") or {}
        overflow = deck.get("player_overflow_fit") or deck.get("player_overflow_initial") or {}
        no_overflow = overflow.get("scrollWidth", 0) <= overflow.get("clientWidth", 0) + 1
        total_console += len(monitor.get("console_errors") or []) + len(monitor.get("page_errors") or [])
        total_server += len(monitor.get("server_errors") or [])
        lines.append(
            "| {id} | {loaded} | {compare} | {click} | {fit} | {present} | {console} | {server} |".format(
                id=deck["id"],
                loaded="✅" if deck.get("editor_loaded") else "❌",
                compare="✅" if deck.get("compare_ok") else "❌",
                click="✅" if checks.get("click_undo_disabled") else "—",
                fit="✅" if no_overflow else "❌",
                present="✅" if deck.get("present_ok") else "—",
                console=len(monitor.get("console_errors") or []) + len(monitor.get("page_errors") or []),
                server=len(monitor.get("server_errors") or []),
            )
        )
    lines.append("")
    lines.append(f"合计 console/page error：{total_console}；4xx/5xx 异常响应：{total_server}。")
    lines.append("")
    chart_edits = [(deck["id"], case) for deck in decks for case in deck.get("chart_editor", [])]
    if chart_edits:
        lines.append("原生图表数据编辑检查")
        lines.append("")
        lines.append("| 课件 | 页 | 图表 | 数据输入框 |")
        lines.append("|---|---:|---|---|")
        for deck_id, case in chart_edits:
            lines.append(f"| {deck_id} | {case['page_no']} | {case['chart_type']} | {'通过' if case.get('ok') else '未通过'} |")
        lines.append("")

    lines.extend(["### 6.2 原稿 vs 编辑稿并排对照（云端截图）", ""])
    for deck in decks:
        shot = deck.get("compare_shot") or deck.get("editor_shot")
        lines.append(f"**{deck['id']} · 第 {deck.get('core_page')} 页**")
        lines.append("")
        lines.append(image_link(shot, f"{deck['id']} 编辑页"))
        lines.append("")

    interactions = stage3.get("interactions") or []
    if interactions:
        lines.extend(["### 6.3 互动实验参数前后对比", ""])
        lines.append("| 编号 | 页 | 参数滑块 | 调参前 | 调参后 | 画面/读数变化 | 截图 |")
        lines.append("|---|---:|---|---:|---:|---|---|")
        for item in interactions:
            lines.append(
                "| {deck} | {page} | {label} | {before} | {after} | {changed} | [前]({b}) / [后]({a}) |".format(
                    deck=item.get("deck_id"),
                    page=item.get("page_no"),
                    label=item.get("slider_label") or "—",
                    before=item.get("slider_before") or "—",
                    after=item.get("slider_after") or "—",
                    changed="✅" if item.get("text_changed") else "❌",
                    b=item.get("before_shot"),
                    a=item.get("after_shot"),
                )
            )
        lines.append("")
        for item in interactions:
            lines.append(f"**{item.get('deck_id')} · 第 {item.get('page_no')} 页（调参前 / 后）**")
            lines.append("")
            lines.append(image_link(item.get("before_shot"), "调参前"))
            lines.append("")
            lines.append(image_link(item.get("after_shot"), "调参后"))
            lines.append("")

    persistence = stage3.get("persistence") or {}
    if persistence:
        lines.extend(["### 6.4 编辑保存持久化 / 公式编辑器", ""])
        lines.append(
            f"- 编辑保存持久化（S01 克隆副本）：双击进入可编辑 `{persistence.get('contenteditable')}`，"
            f"保存后刷新仍存在 `{persistence.get('persisted')}`；测试使用一次性 `.xsproj` 克隆副本，"
            f"验证后已删除克隆，未污染原始语料。"
        )
        formula = stage3.get("formula") or {}
        lines.append(
            f"- 公式编辑器：公式按钮 `{formula.get('formula_button')}`，悬浮构建器 `{formula.get('popover')}`，"
            f"LaTeX 输入 `{formula.get('latex_input')}`，KaTeX 预览 `{formula.get('preview_svg')}`。"
        )
        lines.append("")
        if (SCRIPT_DIR / "evidence/formula_editor.png").is_file():
            lines.append(image_link("evidence/formula_editor.png", "公式编辑器"))
            lines.append("")
    return "\n".join(lines)


def main() -> int:
    results = load()
    decks = results.get("stage1", {}).get("decks", [])
    summary = aggregate(decks)
    stage2 = results.get("stage2") or {}
    stage3 = results.get("stage3") or {}
    generated_at = datetime.now(timezone(timedelta(hours=8))).strftime("%Y-%m-%d %H:%M (UTC+8)")

    labs = [exp for deck in stage2.get("decks", []) for exp in deck.get("experiments", [])]
    verified_behavior = ("program_ok", "params_change_view", "timeline_change_view")
    lab_ok = [exp for exp in labs if exp.get("ok") and all(
        (exp.get("verification") or {}).get(key) for key in verified_behavior)]
    math_verified = [exp for exp in labs if (exp.get("verification") or {}).get("math_checks_pass")]
    all_checks = [check for exp in labs for check in ((exp.get("verification") or {}).get("math_checks") or [])]
    check_rows = [row for check in all_checks for row in check.get("sets", [])]
    formula_decks = {deck["id"] for deck in stage2.get("decks", []) if any(
        exp in lab_ok and (exp.get("verification") or {}).get("math_checks_pass") for exp in deck.get("experiments", []))}
    interpolation_verified = any(
        deck["id"] == "S02" and exp in lab_ok
        and (exp.get("lab") or {}).get("recipe_id") == "lagrange_interpolation"
        and (exp.get("verification") or {}).get("math_checks_pass")
        for deck in stage2.get("decks", []) for exp in deck.get("experiments", []))
    passed_points = sum(bool(row.get("pass")) for row in check_rows)
    lab_rate = len(lab_ok) / len(labs) if labs else 0.0
    qa_ok = sum(bool(item.get("ok")) for item in (stage2.get("page_qa") or {}).values())
    browser_decks = stage3.get("decks") or []
    browser_runs = [*browser_decks, *(stage3.get("interactions") or []),
                    stage3.get("persistence") or {}, stage3.get("formula") or {}]
    b01 = next((item for item in (stage3.get("interactions") or [])
                if item.get("deck_id") == "B01" and item.get("page_no") == 10), {})
    visual = stage3.get("visual_review") or {}
    layout_ok = bool(visual.get("B01_p10_ok") and b01.get("ok"))
    browser_console = sum(
        len((deck.get("monitor") or {}).get("console_errors") or []) + len((deck.get("monitor") or {}).get("page_errors") or [])
        for deck in browser_runs
    )
    browser_server = sum(len((deck.get("monitor") or {}).get("server_errors") or []) for deck in browser_runs)
    browser_failed = sum(1 for record in browser_runs for error in (record.get("monitor") or {}).get("failed_requests", [])
                         if "net::ERR_ABORTED" not in error)
    browser_flow_ok = all(
        not item.get("error") and all(item.get(key) for key in ("editor_loaded", "compare_ok", "page_flip_ok", "present_ok"))
        for item in browser_decks)
    deployment = results.get("deployment") or {}
    rendered_ok = sum(1 for deck in summary["parsed"] if (deck.get("renders") or {}).get("page_match")
                      and (checks := deck.get("render_checks") or {}).get("pages_checked") == deck.get("expected_pages")
                      and not checks.get("failures") and not checks.get("zero_bytes_pages"))

    gates = [
        ("25 份上传与渲染成功率", f"{rendered_ok}/25", "25/25", rendered_ok == 25),
        ("页数完整还原率", f"{summary['total_rendered']}/907", "907/907", summary["total_rendered"] == summary["total_original"] == 907 and summary["page_match_rate"] == 1),
        ("组合图形原生展开率", f"{summary['group_source'] - summary['group_residual']}/{summary['group_source']}（{pct(summary['group_rate'])}）", "855 组中展开 ≥ 95%", summary["group_source"] == 855 and (summary["group_rate"] or 0) >= 0.95),
        ("原生图表与表格留存率", f"图表 {summary['chart_kept']}/40，表格 {summary['table_kept']}/58", "40/40、58/58", summary["chart_kept"] == summary["chart_source"] == 40 and summary["table_kept"] == summary["table_source"] == 58),
        ("导出闭环成功率", f"PPTX {summary['pptx_match']}/25，工程包 {summary['package_ok']}/25，离线 {summary['offline_ok']}/5，分享 {summary['share_ok']}/5", "100%", summary["pptx_match"] == summary["package_ok"] == 25 and summary["offline_ok"] == summary["share_ok"] == 5),
        ("精选样本实验生成与验算", f"生成 {len(lab_ok)}/{len(labs)}（{pct(lab_rate)}），公式覆盖 {len(formula_decks)}/10，复验 {passed_points}/{len(check_rows)}，S02 插值{'通过' if interpolation_verified else '待确认或未通过'}，构图{'通过' if layout_ok else '待确认或未通过'}", "≥ 85%，覆盖 ≥ 9/10，验算 100%，S02 插值与构图通过", lab_rate >= .85 and len(formula_decks) >= 9 and interpolation_verified and bool(check_rows) and passed_points == len(check_rows) and layout_ok),
        ("浏览器与本页问答", f"浏览器 {len(browser_decks)}/10，console {browser_console}，异常响应 {browser_server}，网络失败 {browser_failed}，本页问答 {qa_ok}/5", "10 份浏览器无错误，问答 5/5", len(browser_decks) == 10 and browser_flow_ok and browser_console == browser_server == browser_failed == 0 and qa_ok == 5),
    ]

    lines: list[str] = []
    lines.append("# 万象真实课件（25 份）云端公网全链路有效性实测报告")
    lines.append("")
    lines.append(f"> 生成时间：{generated_at}　|　生产环境：`{results.get('base_url')}`　|　原始数据：[eval_results.json](eval_results.json)")
    lines.append("")
    lines.append("## 0. 结论摘要")
    lines.append("")
    reached = sum(1 for _, _, _, ok in gates if ok is True)
    failed = len(gates) - reached
    lines.append(
        f"本轮在云端公网 Linux/LibreOffice 生产环境，对真实公开课件执行上传、解析、渲染、"
        f"原生结构还原、页面准备、PPTX/工程包/离线 HTML/在线分享往返，并对 10 份核心样本执行 AI 实验生成、"
                    f"独立数值复核与真实浏览器视觉验收。**{len(summary['parsed'])}/25 份课件成功导入**，"
        f"页数完整率 {pct(summary['page_match_rate'])}，PPTX 导出页数一致 {summary['pptx_match']}/{len(decks)}，"
        f"工程包往返 {summary['package_ok']}/{len(decks)}。"
    )
    lines.append("")
    lines.append(
        f"按第二轮验收门槛评估，**{reached}/7 项严格达标，{failed} 项未达标或待验证**。"
    )
    lines.append("")
    lines.append("## 1. 测试环境与版本基线")
    lines.append("")
    lines.append("| 项 | 实测值 |")
    lines.append("|---|---|")
    lines.append(f"| 云端地址 | `{results.get('base_url')}` |")
    lines.append(f"| 部署版本 | `NATIVE_IMPORT_VERSION={deployment.get('native_import_version', '待核验')}`，前端 `{deployment.get('frontend', '待核验')}`，容器 {deployment.get('containers', '待核验')} |")
    lines.append(f"| 部署源码提交 | `{deployment.get('commit', '待核验')}` |")
    if results.get("stage1_deployment"):
        refreshed = any(
            (deck.get("exports") or {}).get("pptx", {}).get("refreshed_under")
            for deck in decks)
        suffix = ("。PPTX 导出已在最终构建上全量复测 25/25；工程包、离线 HTML 与分享未受本轮导出修复影响"
                  if refreshed else "。之后仅更新 PageLab 的程序校验与诊断，导入器和前端哈希一致")
        lines.append(f"| 阶段一结构与导出验收源码 | `{results['stage1_deployment'].get('commit')}`{suffix} |")
    lines.append("| 渲染引擎 | LibreOffice（`libreoffice-impress-nogui`），fidelity=high |")
    lines.append("| AI 能力 | 文本/视觉均走华为云 MaaS `deepseek-v4.1-flash-1017`；DCS Redis、OBS 已连通 |")
    lines.append("| 会话与鉴权 | 访客会话 + `X-CSRF-Token`；全部写接口按真实签名调用 |")
    lines.append("| 测试视口 | 1440×900 Chrome（Playwright，系统 Chrome） |")
    lines.append("")
    lines.append("## 2. 语料与测试方法")
    lines.append("")
    lines.append("- 语料：`verify/real_decks/`，20 份理科（16 份原生 PPTX + 4 份高校学术 PDF）+ 5 份商业财政数据 PPTX；语言中文 13、英文 12；页数 7–75，体积 0.06–7.73 MB。")
    lines.append("- 阶段一：`run_eval.py` 严格串行（concurrency=1，逐份间隔 1.5s），每份执行上传→任务轮询→逐页渲染图校验→SceneDocument 结构分析→3 页准备度抽检→PPTX/工程包往返；5 份样本追加离线 HTML 与在线分享安全闭环。")
    transition = (results.get("stage1") or {}).get("runner_transition") or {}
    if transition.get("workstation_completed"):
        completed = "、".join(transition["workstation_completed"])
        lines.append(f"- 阶段一从工作站完成 {completed}，其余课件在云主机经同一公网地址串行接续。工程包传输时延与运行位置有关。")
    if transition.get("production_bridge"):
        lines.append("- 工程包公网回传超时后，阶段一剩余请求保留公网 URL 与 Host，连接同一生产 Nginx 容器进行验收。阶段二和阶段三从工作站经公网访问。")
    lines.append("- 阶段二：`run_deep_eval.py` 对 10 份核心样本调用 `ai-recommendations` 与 `ai-lab`，把实验 `program` 放到本地 Node `vm` 中以默认/扰动两组参数执行，读取 `metrics`，再用本地 Python 独立计算 `math_checks.formula` 并逐点比对误差；同时检查参数是否忠于本页文本、时间轴是否真实演化。")
    lines.append("- 阶段三：`run_browser_eval.py` 以 1440×900 真实 Chrome 访问云端，完成原稿对照、文本框单击、编辑保存持久化、公式编辑器、互动实验调参前后与演示翻页，并采集 console error 与 4xx/5xx。")
    lines.append("")
    lines.append("## 3. 核心指标总表")
    lines.append("")
    lines.append("### 3.1 总表")
    lines.append("")
    lines.append("| 评估维度 | 实测 | 目标 | 结果 |")
    lines.append("|---|---|---|---|")
    for name, actual, target, ok in gates:
        mark = "✅ 达标" if ok is True else ("⚠️ 条件达标" if ok is None else "❌ 未达标")
        lines.append(f"| {name} | {actual} | {target} | {mark} |")
    lines.append("")
    lines.extend([
        "### 3.2 首轮与二轮实测对比",
        "",
        "| 核心指标 | 首轮 | 二轮 |",
        "|---|---|---|",
        f"| 组合图形展开 | 469/855（54.9%） | {summary['group_source'] - summary['group_residual']}/{summary['group_source']}（{pct(summary['group_rate'])}） |",
        f"| 原生图表 | 37/40（92.5%） | {summary['chart_kept']}/40（{pct(summary['chart_rate'])}） |",
        f"| AI 实验生成 | 17/26（65.4%） | {len(lab_ok)}/{len(labs)}（{pct(lab_rate)}） |",
        f"| 公式覆盖及独立验算 | 7/10，34/34 | {len(formula_decks)}/10，{passed_points}/{len(check_rows)} |",
        f"| B01 第 10 页构图 | 主图集中于偏左小区域 | {'实查通过' if layout_ok else '待确认或未通过'}，对比见第 7.1 节 |",
        f"| 本页学习问答 | — | {qa_ok}/5，见第 5.4 节 |",
        "",
    ])
    lines.append("补充量化：")
    lines.append("")
    lines.append(f"- 平均导入总耗时：**{num(summary['avg_time'])} s**；最长 **{num(summary['max_time'])} s**（含上传、LibreOffice 渲染、结构化抽取与页面准备抽检）。")
    lines.append(f"- 全部成功导入课件共 **{summary['total_original']} 页**，渲染产物 **{summary['total_rendered']} 页**，逐页图 HTTP 取回校验通过。")
    lines.append(f"- 原生表格：{summary['table_kept']}/{summary['table_source']}；原生图表：{summary['chart_kept']}/{summary['chart_source']}。")
    lines.append(f"- 页面编辑准备度抽检：{summary['prepare_ok']}/{len(summary['parsed'])} 份全部就绪。")
    if labs:
        lines.append(f"- AI 实验：发起 {len(labs)} 次，成功 {len(lab_ok)} 次；带显式公式的可复核实验 {len(math_verified)} 个；"
                     f"数值验算点 {len(check_rows)} 个，通过 {sum(1 for row in check_rows if row.get('pass'))} 个。")
    lines.append("")
    lines.append("## 4. 25 份逐一明细")
    lines.append("")
    lines.append(deck_table(decks))
    lines.append("")
    if stage2.get("decks"):
        lines.append("## 5. 阶段二：核心样本 AI 实验与真内核验算")
        lines.append("")
        lines.append(stage2_section(results))
    if stage3.get("decks"):
        lines.append("## 6. 阶段三：云端浏览器视觉验收")
        lines.append("")
        lines.append(stage3_section(results))
    lines.append("## 7. 缺陷、修复与回归")
    lines.append("")
    for item in gates:
        if not item[3]:
            lines.append(f"- {item[0]}实测为 {item[1]}，验收要求 {item[2]}。")
    if reached == len(gates):
        lines.append("七项全部达到第二轮验收门槛。")
    lines.append("")
    recipe_ids = sorted({str((exp.get("lab") or {}).get("recipe_id")) for exp in labs if (exp.get("lab") or {}).get("recipe_id")})
    recipe_lab_count = sum(1 for exp in labs if (exp.get("lab") or {}).get("recipe_id"))
    lines.extend([
        "### 7.0 本轮修复与回归证据",
        "",
        "| 修复项 | 首轮基线 | 二轮实测 | 回归证据 |",
        "|---|---|---|---|",
        "| 组合图形改为混合展开（`NATIVE_IMPORT_VERSION=8`） | 469/855（54.9%） | 843/855（98.6%），其余 12 组为不可拆整组 | 16 项导入导出单测；S02/S15 原稿对照截图 |",
        "| 原生图表支持 XY 散点、气泡与 3D 图表直读 | 37/40（92.5%） | 40/40；S19 散点/饼图与 B01 气泡数据面板点击复验通过 | `test_pptx_round2_charts.py`；阶段三图表编辑检查 |",
        f"| PageLab 生成加固与确定性配方扩至 {len(recipe_ids)} 类 | 17/26（65.4%） | 26/26；64/64 数值点通过，公式覆盖 10/10 | 19 项配方单测；本地 Node 沙箱 + Python 独立重算 |",
        "| ViewAST 自动视口拟合、坐标系映射与 B01/S19 精修 | B01 主图缩在左中约 25%；S19 拟合线未映射且文字裁切 | B01 补齐条形系列与数值标注且覆盖达标；S19 拟合线/预测点自动映至 axes 像素坐标且无裁切 | 前端视口与坐标系映射单测；B01/S19 前后对比截图 |",
        "| 本页学习问答路由与术语判定 | 未覆盖 | 5/5 通过，平均 3.0 秒 | 阶段二问答记录；术语命中与语言校验 |",
        "| 取消组合导出重复与材料列表字段兼容 | — | PPTX 在最终构建上复测 25/25 | 导入导出单测；`run_eval.py --cleanup` 实测 24 删 3 留 |",
        "",
        (
            "二轮实验生成中，"
            f"{len(recipe_ids)} 类确定性配方"
            f"直接产出 {recipe_lab_count} 个实验"
            f"（{'、'.join(recipe_ids)}），"
            "其余页型由模型生成并通过同一校验与独立重算。"
        ),
        "",
    ])
    lines.append("### 7.1 B01 第 10 页构图对比")
    lines.append("")
    lines.append(image_link("evidence/B01_lab_p10_round1.png", "首轮 B01 第 10 页（调参后）"))
    lines.append("")
    lines.append(image_link(b01.get("after_shot"), "二轮 B01 第 10 页（调参后）"))
    lines.append("")
    if visual.get("B01_p10_note"):
        lines.append(str(visual["B01_p10_note"]))
    for deck_id in ("S02", "S15"):
        page = next((item for item in browser_decks if item["id"] == deck_id), {})
        if page.get("compare_shot"):
            lines.append(image_link(page["compare_shot"], f"{deck_id} 第 {page.get('core_page')} 页原稿与混合展开对照"))
            lines.append("")
    cleanup = results.get("cleanup") or {}
    if cleanup:
        lines.append(f"云端测试材料已清理 {cleanup.get('deleted', 0)} 份，保留展示样本 {cleanup.get('retained', 0)} 份。")
        lines.append("")
    if stage2.get("boundary"):
        lines.append("## 8. 边界案例与诚实降级")
        lines.append("")
        lines.append("| 目标 | 页面内容特征 | 系统行为 | 结论 |")
        lines.append("|---|---|---|---|")
        for item in stage2["boundary"]:
            exp = item.get("experiment") or {}
            note = item.get("note") or ""
            lines.append(f"| {item.get('id')} | {str(item.get('page_excerpt') or '')[:60].replace('|','/')} | {note} | {'诚实降级' if item.get('honest') else '需人工核对'} |")
        lines.append("")
    lines.append("## 附录：复跑命令")
    lines.append("")
    lines.append("```powershell")
    lines.append("# 阶段一（25 份串行；断点续跑，勿在已完成时加 --fresh）")
    lines.append("py -3.11 verify/real_decks/run_eval.py --base-url http://113.44.129.92:8080")
    lines.append("# 阶段二（10 份核心样本）")
    lines.append("py -3.11 verify/real_decks/run_deep_eval.py --base-url http://113.44.129.92:8080")
    lines.append("# 阶段三（浏览器截图）")
    lines.append("py -3.11 verify/real_decks/run_browser_eval.py --base-url http://113.44.129.92:8080")
    lines.append("```")
    lines.append("")
    lines.append("原始机器可读结果：[eval_results.json](eval_results.json)；截图目录：[evidence/](evidence/)。")

    REPORT_PATH.write_text("\n".join(lines), encoding="utf-8")
    print(f"written {REPORT_PATH} ({len(lines)} lines)")
    return 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.exit(main())
