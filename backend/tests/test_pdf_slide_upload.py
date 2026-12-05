from io import BytesIO

import pymupdf
from PIL import Image
from pptx import Presentation

from app.api import routes_materials
from app.api.routes_materials import _convert_pdf_upload
from app.parsers.pdf_to_pptx import convert_pdf_to_pptx


def test_builtin_pdf_is_prepared_once_and_copies_stay_independent(monkeypatch, tmp_path):
    source = tmp_path / "sample.pdf"
    source.write_bytes(b"sample unchanged")
    converted = []

    def convert(pdf_path, target):
        converted.append(pdf_path.read_bytes())
        pdf_path.unlink()
        target.write_bytes(b"prepared deck")
        originals = target.parent / "pdf-source"
        originals.mkdir()
        (originals / "s01.png").write_bytes(b"page preview")
        return 1

    monkeypatch.setattr(routes_materials, "_convert_pdf_upload", convert)
    cache = tmp_path / "cache"
    first = tmp_path / "first" / "original.pptx"
    second = tmp_path / "second" / "original.pptx"
    routes_materials._copy_builtin_sample(source, first, cache)
    first.write_bytes(b"user changed their copy")
    routes_materials._copy_builtin_sample(source, second, cache)

    assert converted == [b"sample unchanged"]
    assert second.read_bytes() == b"prepared deck"
    assert (second.parent / "pdf-source" / "s01.png").read_bytes() == b"page preview"
    assert source.read_bytes() == b"sample unchanged"


def test_pdf_upload_separates_original_pixels_from_editable_text(tmp_path):
    source = tmp_path / "original.pdf"
    target = tmp_path / "original.pptx"
    with pymupdf.open() as pdf:
        page = pdf.new_page(width=320, height=240)
        page.draw_rect(pymupdf.Rect(0, 0, 320, 60), color=None, fill=(0, 0, 1))
        page.insert_text((24, 40), "Editable title", fontsize=20, color=(1, 1, 1))
        page.draw_line((40, 150), (240, 188), color=(1, 0, 0), width=5)
        pdf.save(source)

    assert _convert_pdf_upload(source, target) == 1
    deck = Presentation(target)
    artwork, title = deck.slides[0].shapes
    assert title.text == "Editable title"
    with Image.open(BytesIO(artwork.image.blob)) as graphics:
        assert graphics.getpixel((96, 96)) == (0, 0, 255)
        assert graphics.crop((60, 50, 500, 145)).getcolors() == [(41800, (0, 0, 255))]
        assert graphics.getpixel((126, 451)) == (255, 0, 0)
    with Image.open(tmp_path / "pdf-source" / "s01.png") as original:
        assert original.crop((60, 50, 500, 145)).getcolors(maxcolors=1000) != [(41800, (0, 0, 255))]


def test_openintro_pdf_keeps_axis_labels_at_their_individual_positions(repo_root, tmp_path):
    source = repo_root / "frontend/src/assets/samples/openintro_normal_sample.pdf"
    target = tmp_path / "normal.pptx"
    assert convert_pdf_to_pptx(source, target, max_pages=5) == 5
    deck = Presentation(target)
    for page_index, labels in [(2, ("-3", "-2", "-1")), (4, ("600", "900", "1200"))]:
        text_boxes = {shape.text: shape for shape in deck.slides[page_index].shapes if shape.has_text_frame}
        ticks = [text_boxes[label] for label in labels]
        assert ticks[0].left < ticks[1].left < ticks[2].left
        assert max(tick.top for tick in ticks) - min(tick.top for tick in ticks) < 12700
