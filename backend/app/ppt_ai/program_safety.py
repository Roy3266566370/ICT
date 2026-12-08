"""ViewAST 实验程序的静态安全白名单检查。"""

from __future__ import annotations

import re

FORBIDDEN_PROGRAM_TOKENS = (
    "fetch",
    "XMLHttpRequest",
    "WebSocket",
    "EventSource",
    "import(",
    "require(",
    "process",
    "document",
    "window",
    "parent",
    "top.",
    "localStorage",
    "sessionStorage",
    "cookie",
    "eval(",
    "Function(",
    "while(true)",
    "while (true)",
    "for(;;)",
    "for (;;)",
    "constructor",
    "prototype",
    "globalThis",
    "Deno",
    "shadowRoot",
    "postMessage",
)
MAX_PROGRAM_CHARS = 20000


class GeneratedViewError(ValueError):
    """视图程序未通过静态安全检查时抛出。"""


def validate_program_static(program: str) -> None:
    if not isinstance(program, str) or not program.strip():
        raise GeneratedViewError("视图程序为空")
    if len(program) > MAX_PROGRAM_CHARS:
        raise GeneratedViewError("视图程序超过长度上限")
    lowered = program.lower()
    for token in FORBIDDEN_PROGRAM_TOKENS:
        # JavaScript 的小写 function 关键字是合法回调语法，只拦截 Function 构造器。
        if token == "Function(":
            blocked = re.search(r"\bFunction\b", program) is not None
        else:
            blocked = token.lower() in lowered
        if blocked:
            raise GeneratedViewError(f"视图程序包含禁止能力：{token}")


__all__ = [
    "FORBIDDEN_PROGRAM_TOKENS",
    "GeneratedViewError",
    "MAX_PROGRAM_CHARS",
    "validate_program_static",
]
