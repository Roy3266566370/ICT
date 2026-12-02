"""将 PDF 转成可编辑的 PPTX，同时为原稿对照保留独立页图。"""

from __future__ import annotations

import io
import re
from pathlib import Path
from typing import Any

from pptx import Presentation
from pptx.dml.color import RGBColor
from pptx.util import Emu, Pt

SLIDE_WIDTH_EMU = 12192000
EMU_PER_PT = 12700
TARGET_IMAGE_WIDTH = 1600
MAX_IMAGE_ZOOM = 3.0
PDF_SOURCE_DIR = "pdf-source"

# 常见 LaTeX/Beamer PDF 导出产生的连字与分离重音符号修补表
_PDF_LIGATURES = str.maketrans({
    "\ufb00": "ff",
    "\ufb01": "fi",
    "\ufb02": "fl",
    "\ufb03": "ffi",
    "\ufb04": "ffl",
})
_CEDILLA_FIXES = (
    (re.compile(r"C\u00b8\s*"), "Ç"),
    (re.compile(r"c\u00b8\s*"), "ç"),
    (re.compile(r"S\u00b8\s*"), "Ş"),
    (re.compile(r"s\u00b8\s*"), "ş"),
)


def _clean_pdf_text(text: str) -> str:
    cleaned = text.translate(_PDF_LIGATURES)
    for pattern, repl in _CEDILLA_FIXES:
        cleaned = pattern.sub(repl, cleaned)
    return cleaned


def _pdf_font_family(font_name: str, flags: int) -> str:
    lower = (font_name or "").lower()
    if any(k in lower for k in ("mono", "courier", "consolas", "cmtt")):
        return "Courier New"
    if (flags & 4) and any(k in lower for k in ("rom", "times", "serif", "georgia", "cmr", "cmmi", "rtx", "txsy")):
        return "Times New Roman"
    if any(k in lower for k in ("rom", "times", "serif", "georgia", "cmr", "cmmi", "rtx", "txsy")):
        return "Times New Roman"
    return "Arial"


def _is_italic(font_name: str, flags: int) -> bool:
    lower = (font_name or "").lower()
    return bool(flags & 2) or any(k in lower for k in ("ital", "slant", "obliq", "cmmi"))


def _is_bold(font_name: str, flags: int) -> bool:
    lower = (font_name or "").lower()
    return bool(flags & 16) or any(k in lower for k in ("bold", "heavy", "black", "demi"))


class PdfConvertError(Exception):
    """PDF 无法转换（损坏 / 加密 / 无页面 / 超页数）。"""

    def __init__(self, message: str, *, page_count: int | None = None, limit_pages: int | None = None) -> None:
        super().__init__(message)
        self.message = message
        self.page_count = page_count
        self.limit_pages = limit_pages


def _import_pymupdf() -> Any:
    try:
        import pymupdf
    except ImportError:
        try:
            import fitz as pymupdf  # type: ignore[no-redef]
        except ImportError as exc:
            raise PdfConvertError("服务器缺少 PDF 解析组件，请安装 PyMuPDF") from exc
    return pymupdf


def _split_line_by_vertical_shift(spans: list[dict[str, Any]]) -> list[list[dict[str, Any]]]:
    """当同一行中存在明显上下错位的片段（例如分式左侧 `Z =` 与分子 `observation - mean`）时按基线拆分，避免错位压线。"""
    visible = [s for s in spans if s.get("text", "").strip()]
    if len(visible) <= 1:
        return [spans]
    groups: list[list[dict[str, Any]]] = []
    current: list[dict[str, Any]] = []
    anchor_y: float | None = None
    for span in spans:
        text = span.get("text", "")
        bbox = span.get("bbox")
        if not text.strip() or not bbox:
            if current:
                current.append(span)
            continue
        cy = (float(bbox[1]) + float(bbox[3])) / 2.0
        size = max(float(span.get("size", 10.0)), 6.0)
        if anchor_y is None:
            anchor_y = cy
            current.append(span)
        elif abs(cy - anchor_y) > size * 0.28:
            groups.append(current)
            current = [span]
            anchor_y = cy
        else:
            current.append(span)
    if current:
        groups.append(current)
    return groups or [spans]


def _build_line_entry(spans: list[dict[str, Any]]) -> dict[str, Any] | None:
    visible = [span for span in spans if span.get("text", "").strip()]
    if not visible:
        return None
    runs: list[dict[str, Any]] = []
    prev_x1: float | None = None
    prev_size = float(visible[0].get("size", 12.0))
    for span in spans:
        raw_text = _clean_pdf_text(span.get("text", ""))
        if not raw_text:
            continue
        bbox = span.get("bbox")
        size = float(span.get("size", prev_size))
        font_name = str(span.get("font", ""))
        flags = int(span.get("flags", 0))
        color = int(span.get("color", 0)) & 0xFFFFFF
        # LaTeX PDF 数学字体与正文字体混排时常缺少显式空格，按水平间隙自动补齐
        if (
            runs
            and prev_x1 is not None
            and bbox is not None
            and raw_text[0] not in " \t.,;:!?)]}%"
            and not runs[-1]["text"].endswith((" ", "\t", "(", "[", "{", "|"))
            and (float(bbox[0]) - prev_x1) > max(size, prev_size) * 0.16
        ):
            raw_text = " " + raw_text
        run_style = {
            "size": size,
            "color": color,
            "bold": _is_bold(font_name, flags),
            "italic": _is_italic(font_name, flags),
            "font_family": _pdf_font_family(font_name, flags),
        }
        if runs and all(runs[-1][k] == run_style[k] for k in run_style):
            runs[-1]["text"] += raw_text
        else:
            runs.append({"text": raw_text, **run_style})
        if bbox is not None and raw_text.strip():
            prev_x1 = float(bbox[2])
            prev_size = size
    if not runs:
        return None
    runs[-1]["text"] = runs[-1]["text"].rstrip()
    runs = [r for r in runs if r["text"]]
    if not runs:
        return None
    x0 = min(float(s["bbox"][0]) for s in visible)
    y0 = min(float(s["bbox"][1]) for s in visible)
    x1 = max(float(s["bbox"][2]) for s in visible)
    y1 = max(float(s["bbox"][3]) for s in visible)
    first_run = runs[0]
    return {
        "bbox": (x0, y0, x1, y1),
        "text": "".join(r["text"] for r in runs),
        "size": max(r["size"] for r in runs),
        "color": first_run["color"],
        "bold": first_run["bold"],
        "italic": first_run["italic"],
        "runs": runs,
    }


def _text_lines(page: Any) -> list[dict[str, Any]]:
    lines: list[dict[str, Any]] = []
    pymupdf = _import_pymupdf()
    flags = pymupdf.TEXTFLAGS_DICT & ~pymupdf.TEXT_PRESERVE_IMAGES
    for block in page.get_text("dict", flags=flags).get("blocks", []):
        if block.get("type") != 0:
            continue
        # PDF blocks can group independent labels across an entire chart axis.
        for line in block.get("lines", []):
            spans = line.get("spans", [])
            for subgroup in _split_line_by_vertical_shift(spans):
                entry = _build_line_entry(subgroup)
                if entry is not None:
                    lines.append(entry)
    return lines


def _render_page(pymupdf: Any, page: Any) -> bytes:
    zoom = max(1.0, min(MAX_IMAGE_ZOOM, TARGET_IMAGE_WIDTH / max(page.rect.width, 1.0)))
    pixmap = page.get_pixmap(matrix=pymupdf.Matrix(zoom, zoom), alpha=False)
    return pixmap.tobytes("png")


def _render_graphics(pymupdf: Any, page: Any, lines: list[dict[str, Any]]) -> bytes:
    """Remove PDF text operators while keeping background colors, vectors and images."""
    if not lines:
        return _render_page(pymupdf, page)
    with pymupdf.open() as copy:
        copy.insert_pdf(page.parent, from_page=page.number, to_page=page.number, annots=False)
        graphics = copy[0]
        for line in lines:
            graphics.add_redact_annot(line["bbox"], fill=None, cross_out=False)
        graphics.apply_redactions(images=0, graphics=0)
        return _render_page(pymupdf, graphics)


def _add_pdf_tables(slide: Any, page: Any, scale: float, dx: float, dy: float) -> list[tuple[float, float, float, float]]:
    """用 PyMuPDF 表格检测提取结构化表格，生成原生 PPTX 表格以触发下游表格交互。"""
    if page.rotation or not hasattr(page, "find_tables"):
        return []
    try:
        found = page.find_tables()
        tables = getattr(found, "tables", None) or []
    except Exception:  # noqa: BLE001
        return []
    boxes = []
    for table in tables[:3]:
        try:
            rows = table.extract() or []
            bbox = table.bbox
        except Exception:  # noqa: BLE001
            continue
        cleaned = [[str(cell or "").strip() for cell in row] for row in rows if isinstance(row, list)]
        if len(cleaned) < 2 or not cleaned[0] or len(cleaned[0]) < 2:
            continue
        if not any(cleaned[0]):
            continue
        col_count = min(12, len(cleaned[0]))
        row_count = min(30, len(cleaned))
        x0, y0, x1, y1 = bbox
        shape = slide.shapes.add_table(
            row_count,
            col_count,
            Emu(int(dx + x0 * scale)),
            Emu(int(dy + y0 * scale)),
            Emu(max(int((x1 - x0) * scale), EMU_PER_PT * 20)),
            Emu(max(int((y1 - y0) * scale), EMU_PER_PT * 12)),
        )
        boxes.append(bbox)
        tbl = shape.table
        for r_idx in range(row_count):
            row = cleaned[r_idx]
            for c_idx in range(col_count):
                tbl.cell(r_idx, c_idx).text = row[c_idx] if c_idx < len(row) else ""
    return boxes


def _add_text_box(slide: Any, line: dict[str, Any], page: Any, scale: float, dx: float, dy: float) -> None:
    x0, y0, x1, y1 = line["bbox"]
    width = (x1 - x0) * scale * 1.12 + 4 * EMU_PER_PT
    height = max((y1 - y0) * scale * 1.06, EMU_PER_PT)
    if page.rotation:
        pymupdf = _import_pymupdf()
        center = pymupdf.Point((x0 + x1) / 2, (y0 + y1) / 2) * page.rotation_matrix
        x0, y0 = center.x - width / scale / 2, center.y - height / scale / 2
    box = slide.shapes.add_textbox(
        Emu(int(dx + x0 * scale)),
        Emu(int(dy + y0 * scale)),
        Emu(int(width)),
        Emu(int(height)),
    )
    box.rotation = page.rotation
    frame = box.text_frame
    frame.word_wrap = len(line.get("text", "")) > 48
    frame.margin_left = frame.margin_right = frame.margin_top = frame.margin_bottom = 0
    paragraph = frame.paragraphs[0]
    runs = line.get("runs") or [{
        "text": line["text"],
        "size": line["size"],
        "color": line["color"],
        "bold": line.get("bold", False),
        "italic": line.get("italic", False),
        "font_family": "Arial",
    }]
    for item in runs:
        font_pt = max(4.0, float(item["size"]) * scale / EMU_PER_PT)
        rgb = int(item["color"]) & 0xFFFFFF
        run = paragraph.add_run()
        run.text = item["text"]
        run.font.size = Pt(round(font_pt, 1))
        run.font.bold = bool(item.get("bold", False))
        run.font.italic = bool(item.get("italic", False))
        if item.get("font_family"):
            run.font.name = str(item["font_family"])
        run.font.color.rgb = RGBColor((rgb >> 16) & 255, (rgb >> 8) & 255, rgb & 255)


def pdf_page_count(path: Path) -> int:
    pymupdf = _import_pymupdf()
    try:
        document = pymupdf.open(str(path))
    except Exception as exc:
        raise PdfConvertError("PDF 无法打开，文件可能已损坏") from exc
    try:
        if document.needs_pass or document.is_encrypted:
            raise PdfConvertError("PDF 已加密，无法读取内容")
        return int(document.page_count)
    finally:
        document.close()


def convert_pdf_to_pptx(
    pdf_path: Path, pptx_path: Path, *, max_pages: int, source_dir: Path | None = None
) -> int:
    """把 PDF 转成 PPTX，返回页数。"""

    pymupdf = _import_pymupdf()
    try:
        document = pymupdf.open(str(pdf_path))
    except Exception as exc:
        raise PdfConvertError("PDF 无法打开，文件可能已损坏") from exc
    try:
        if document.needs_pass or document.is_encrypted:
            raise PdfConvertError("PDF 已加密，无法读取内容")
        total = int(document.page_count)
        if total == 0:
            raise PdfConvertError("PDF 没有可读取的页面")
        if total > max_pages:
            raise PdfConvertError(
                f"页数 {total} 超过 {max_pages} 页上限", page_count=total, limit_pages=max_pages
            )

        first = document[0].rect
        slide_w = SLIDE_WIDTH_EMU
        slide_h = max(int(slide_w * first.height / max(first.width, 1.0)), 1)
        presentation = Presentation()
        presentation.slide_width = Emu(slide_w)
        presentation.slide_height = Emu(slide_h)
        blank = presentation.slide_layouts[6]

        if source_dir is not None:
            source_dir.mkdir(parents=True, exist_ok=True)
        for page in document:
            rect = page.rect
            scale = min(slide_w / max(rect.width, 1.0), slide_h / max(rect.height, 1.0))
            dx = (slide_w - rect.width * scale) / 2
            dy = (slide_h - rect.height * scale) / 2
            # OCR-only text already appears as pixels in scanned pages.
            has_visible_text = any(kind in {"fill-text", "stroke-text"} for kind, _ in page.get_bboxlog())
            lines = _text_lines(page) if has_visible_text else []
            slide = presentation.slides.add_slide(blank)
            artwork = _render_graphics(pymupdf, page, lines)
            if source_dir is not None:
                original = _render_page(pymupdf, page) if lines else artwork
                (source_dir / f"s{page.number + 1:02d}.png").write_bytes(original)
            picture = slide.shapes.add_picture(
                io.BytesIO(artwork),
                Emu(int(dx)),
                Emu(int(dy)),
                Emu(int(rect.width * scale)),
                Emu(int(rect.height * scale)),
            )
            picture.name = "PDF artwork" if lines else "PDF scanned page"
            # The editable table already supplies text for its own cells.
            table_boxes = _add_pdf_tables(slide, page, scale, dx, dy) if lines else []
            for line in lines:
                x0, y0, x1, y1 = line["bbox"]
                cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
                if not any(tx0 <= cx <= tx1 and ty0 <= cy <= ty1 for tx0, ty0, tx1, ty1 in table_boxes):
                    _add_text_box(slide, line, page, scale, dx, dy)

        pptx_path.parent.mkdir(parents=True, exist_ok=True)
        presentation.save(str(pptx_path))
        return total
    finally:
        document.close()
