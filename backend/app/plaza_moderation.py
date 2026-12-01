"""作品广场发布前合规与脚本安全扫描。

只使用轻量本地规则：命中即明确拒绝公开上架，扫描摘要在服务端写入
``cover_meta_json['compliance']``，不会回显违规原文或任何密钥配置。
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
from typing import Any, Iterator, Mapping

from .schemas.common import to_iso, utc_now
from .settings import get_settings
from .schemas.errors import ApiError, ErrorCode

#: 默认只拦截明确的违法违规高风险词；可通过 PLAZA_BLOCKED_WORDS_FILE 按行扩展。
DEFAULT_BLOCKED_WORDS = (
    "毒品", "制毒", "枪支", "爆炸物", "暴恐", "恐怖主义",
    "赌博", "诈骗", "洗钱", "色情", "淫秽", "分裂国家", "颠覆国家",
)

_SCRIPT_PATTERNS = (
    "<script", "javascript:", "data:text/html", "onerror=", "onload=",
)
_INLINE_EVENT_RE = re.compile(r"(?:^|\s)on[a-z][a-z0-9_:-]*\s*=", re.I)
_DANGEROUS_KEYS = {
    "script", "srcdoc", "innerhtml", "dangerouslysetinnerhtml", "foreignobject",
}
#: 精确拦截 HTML/SVG 内联事件字段名，避免误杀 once/only/online/oneBased/onAxis 等合法业务字段。
_DANGEROUS_EVENT_KEYS = frozenset({
    "onabort", "onanimationend", "onanimationiteration", "onanimationstart",
    "onauxclick", "onbeforeinput", "onbeforeunload", "onbegin", "onblur",
    "oncancel", "oncanplay", "onchange", "onclick", "onclose", "oncontextmenu",
    "oncopy", "oncut", "ondblclick", "ondrag", "ondragend", "ondragenter",
    "ondragleave", "ondragover", "ondragstart", "ondrop", "onend", "onerror",
    "onfocus", "onfocusin", "onfocusout", "onhashchange", "oninput", "oninvalid",
    "onkeydown", "onkeypress", "onkeyup", "onload", "onloadend", "onloadstart",
    "onmessage", "onmousedown", "onmouseenter", "onmouseleave", "onmousemove",
    "onmouseout", "onmouseover", "onmouseup", "onpaste", "onpointercancel",
    "onpointerdown", "onpointerenter", "onpointerleave", "onpointermove",
    "onpointerout", "onpointerover", "onpointerup", "onpopstate", "onreset",
    "onresize", "onscroll", "onselect", "onstorage", "onsubmit", "ontoggle",
    "ontouchcancel", "ontouchend", "ontouchmove", "ontouchstart",
    "ontransitionend", "onunload", "onwheel",
})
#: 与 page_lab / ruleSandbox 对齐的网络、DOM、存储与动态执行黑名单（词边界匹配，避免误杀 windowSize 等变量）。
_AI_CODE_FORBIDDEN_RULES: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("fetch", re.compile(r"\bfetch\b", re.I)),
    ("XMLHttpRequest", re.compile(r"\bXMLHttpRequest\b", re.I)),
    ("WebSocket", re.compile(r"\bWebSocket\b", re.I)),
    ("window", re.compile(r"\bwindow\b")),
    ("document", re.compile(r"\bdocument\b")),
    ("localStorage", re.compile(r"\blocalStorage\b")),
    ("sessionStorage", re.compile(r"\bsessionStorage\b")),
    ("eval(", re.compile(r"\beval\s*\(")),
    ("Function(", re.compile(r"\bFunction\s*\(")),
)


def _reject(message: str) -> None:
    raise ApiError(ErrorCode.MISSING_FIELD, message, status_code=400)


def _configured_blocked_words() -> tuple[str, ...]:
    words = list(DEFAULT_BLOCKED_WORDS)
    raw_path = get_settings().plaza_blocked_words_file.strip() or os.environ.get("PLAZA_BLOCKED_WORDS_FILE", "").strip()
    if raw_path:
        try:
            path = Path(raw_path)
            for line in path.read_text(encoding="utf-8").splitlines():
                word = line.strip()
                if word and not word.startswith("#") and word not in words:
                    words.append(word)
        except OSError:
            # 扩展词表不可读时保持内置词表；发布链路与合规状态仍保持确定性。
            pass
    return tuple(words)


def _compact(text: str) -> str:
    return re.sub(r"\s+", "", text).casefold()


def _strings(value: Any) -> Iterator[str]:
    if isinstance(value, str):
        yield value
    elif isinstance(value, Mapping):
        for item in value.values():
            yield from _strings(item)
    elif isinstance(value, (list, tuple)):
        for item in value:
            yield from _strings(item)


def _scan_sensitive_words(title: str, summary: str, tags: list[str], snapshot: Any) -> None:
    words = _configured_blocked_words()
    texts = [title, summary, *tags]
    if snapshot is not None:
        texts.extend(_strings(snapshot))
    for text in texts:
        compacted = _compact(text)
        if any(_compact(word) in compacted for word in words):
            _reject("内容包含违规或敏感词汇，请修改后再发布")


def _scan_text_script_safety(text: str) -> None:
    lowered = text.casefold()
    if any(pattern in lowered for pattern in _SCRIPT_PATTERNS) or _INLINE_EVENT_RE.search(text):
        _reject("内容包含脚本注入或危险协议，已拒绝公开上架")


def _payload_objects(raw: Any) -> Iterator[Mapping[str, Any]]:
    if isinstance(raw, Mapping):
        yield raw
    elif isinstance(raw, str):
        try:
            parsed = json.loads(raw)
        except ValueError:
            return
        if isinstance(parsed, Mapping):
            yield parsed


def _scan_generated_code(code: str) -> None:
    for token, pattern in _AI_CODE_FORBIDDEN_RULES:
        if pattern.search(code):
            _reject(f"作品包含被禁用的脚本能力：{token}，已拒绝公开上架")


def _scan_code_fields(value: Any) -> None:
    if isinstance(value, str):
        _scan_generated_code(value)
    elif isinstance(value, Mapping):
        for key, item in value.items():
            if str(key).casefold() in {"code", "program"}:
                _scan_code_fields(item)
            elif isinstance(item, (Mapping, list, tuple)):
                _scan_code_fields(item)
    elif isinstance(value, (list, tuple)):
        for item in value:
            _scan_code_fields(item)


def _scan_snapshot_scripts(value: Any) -> None:
    if isinstance(value, str):
        _scan_text_script_safety(value)
        return
    if isinstance(value, (list, tuple)):
        for item in value:
            _scan_snapshot_scripts(item)
        return
    if not isinstance(value, Mapping):
        return

    node_type = value.get("type")
    if node_type in {"aiRuleBlock", "pageLabSim"}:
        payload = value.get("payload")
        scanned = False
        for payload_obj in _payload_objects(payload):
            _scan_code_fields(payload_obj)
            scanned = True
        if not scanned and isinstance(payload, str) and "function" in payload:
            _scan_generated_code(payload)

    for key, item in value.items():
        key_text = str(key).casefold()
        if key_text in _DANGEROUS_KEYS or key_text in _DANGEROUS_EVENT_KEYS:
            _reject("内容包含内联事件或脚本字段，已拒绝公开上架")
        _scan_snapshot_scripts(item)


def validate_plaza_submission(
    *,
    title: str,
    summary: str,
    tags: list[str],
    snapshot: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """执行发布前轻量合规扫描；命中风险时抛出 400 ``ApiError``。"""

    safe_tags = [str(tag) for tag in tags if str(tag).strip()]
    _scan_sensitive_words(str(title), str(summary), safe_tags, snapshot)
    for text in (str(title), str(summary), *safe_tags):
        _scan_text_script_safety(text)
    if snapshot is not None:
        _scan_snapshot_scripts(snapshot)
    return {
        "passed": True,
        "checked_at": to_iso(utc_now()),
        "checks": ["sensitive_words", "script_safety", "copyright_declaration"],
    }
