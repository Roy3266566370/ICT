from io import BytesIO

import pymupdf
import pytest
from PIL import Image, ImageDraw
from PIL.PngImagePlugin import PngInfo
from pptx import Presentation

from app.parsers.pdf_to_pptx import convert_pdf_to_pptx


def _illustration(*, transparent=False):
    image = Image.new("RGBA" if transparent else "RGB", (100, 80),
                      (0, 0, 0, 0) if transparent else (240, 80, 50))
    ImageDraw.Draw(image).rectangle((20, 16, 79, 63), fill=(10, 60, 170))
    stream = BytesIO()
    image.save(stream, "PNG")
    return stream.getvalue()


@pytest.mark.parametrize("transparent", [False, True])
def test_convert_pdf_extracts_bitmap_and_removes_it_from_artwork(tmp_path, transparent):
    source = tmp_path / "illustration.pdf"
    target = tmp_path / "illustration.pptx"
    original = tmp_path / "pdf-source"
    with pymupdf.open() as pdf:
        page = pdf.new_page(width=400, height=300)
        page.draw_rect(page.rect, color=None, fill=(0.2, 0.4, 0.6))
        page.insert_image(pymupdf.Rect(200, 100, 300, 180), stream=_illustration(transparent=transparent))
        page.insert_text((35, 45), "Editable PDF illustration", color=(1, 1, 1))
        pdf.save(source)

    assert convert_pdf_to_pptx(source, target, max_pages=1, source_dir=original) == 1
    deck = Presentation(target)
    artwork, picture, title = deck.slides[0].shapes
    assert picture.name == "PDF image 1"
    assert (picture.left, picture.top, picture.width, picture.height) == (6096000, 3048000, 3048000, 2438400)
    assert title.text == "Editable PDF illustration"
    with Image.open(BytesIO(picture.image.blob)) as pixels:
        assert pixels.getpixel((50, 40))[:3] == (10, 60, 170)
        if transparent:
            assert pixels.mode == "RGBA"
            assert pixels.getpixel((2, 2))[3] == 0
    with Image.open(BytesIO(artwork.image.blob)) as pixels:
        assert pixels.crop((595, 295, 905, 545)).getcolors() == [(77500, (51, 102, 153))]
    with Image.open(original / "s01.png") as pixels:
        assert pixels.getpixel((750, 420)) == (10, 60, 170)


def test_convert_pdf_keeps_image_on_multicolored_background(tmp_path):
    source = tmp_path / "busy.pdf"
    target = tmp_path / "busy.pptx"
    with pymupdf.open() as pdf:
        page = pdf.new_page(width=400, height=300)
        page.draw_rect(pymupdf.Rect(0, 0, 250, 300), color=None, fill=(0.15, 0.3, 0.6))
        page.insert_image(pymupdf.Rect(200, 100, 300, 180), stream=_illustration())
        page.insert_text((30, 45), "Complex background")
        pdf.save(source)

    convert_pdf_to_pptx(source, target, max_pages=1)
    artwork, title = Presentation(target).slides[0].shapes
    assert title.text == "Complex background"
    with Image.open(BytesIO(artwork.image.blob)) as pixels:
        assert pixels.getpixel((750, 420)) == (10, 60, 170)


def test_convert_pdf_keeps_a_clipped_image_clipped(tmp_path):
    source = tmp_path / "clipped.pdf"
    target = tmp_path / "clipped.pptx"
    with pymupdf.open() as pdf:
        page = pdf.new_page(width=400, height=300)
        page.insert_text((30, 45), "Clipped illustration")
        page.insert_image(pymupdf.Rect(200, 100, 300, 180), stream=_illustration())
        image_stream = page.get_contents()[-1]
        pdf.update_stream(image_stream, b"q 200 120 50 80 re W n\n" + pdf.xref_stream(image_stream) + b"\nQ")
        pdf.save(source)

    convert_pdf_to_pptx(source, target, max_pages=1)
    artwork, title = Presentation(target).slides[0].shapes
    assert title.text == "Clipped illustration"
    with Image.open(BytesIO(artwork.image.blob)) as pixels:
        assert pixels.getpixel((700, 420)) == (10, 60, 170)
        assert pixels.getpixel((800, 420)) == (255, 255, 255)


def test_convert_pdf_tracks_each_placement_of_a_reused_bitmap_on_a_rotated_page(tmp_path):
    source = tmp_path / "rotated.pdf"
    target = tmp_path / "rotated.pptx"
    with pymupdf.open() as pdf:
        page = pdf.new_page(width=400, height=300)
        xref = page.insert_image(pymupdf.Rect(40, 50, 140, 130), stream=_illustration())
        page.insert_image(pymupdf.Rect(210, 120, 310, 200), xref=xref)
        page.set_rotation(90)
        pdf.save(source)

    convert_pdf_to_pptx(source, target, max_pages=1)
    deck = Presentation(target)
    artwork, first, second = deck.slides[0].shapes
    assert artwork.name == "PDF artwork"
    assert (first.name, second.name) == ("PDF image 1", "PDF image 2")
    assert (first.left, first.top, first.width, first.height) == (6908800, 1625600, 3251200, 4064000)
    assert (second.left, second.top) == (4064000, 8534400)
    with Image.open(BytesIO(first.image.blob)) as picture:
        assert picture.size == (80, 100)


def test_convert_pdf_extracts_one_layer_per_placement_of_duplicate_bitmaps(tmp_path):
    source = tmp_path / "duplicate-bitmaps.pdf"
    target = tmp_path / "duplicate-bitmaps.pptx"
    first = _illustration()
    metadata = PngInfo()
    metadata.add_text("Title", "Second resource with the same pixels")
    second = BytesIO()
    with Image.open(BytesIO(first)) as image:
        image.save(second, "PNG", pnginfo=metadata)
    with pymupdf.open() as pdf:
        page = pdf.new_page(width=400, height=300)
        left = page.insert_image(pymupdf.Rect(20, 30, 120, 110), stream=first)
        right = page.insert_image(pymupdf.Rect(240, 150, 340, 230), stream=second.getvalue())
        assert left != right
        pdf.save(source)

    convert_pdf_to_pptx(source, target, max_pages=1)
    artwork, left, right = Presentation(target).slides[0].shapes
    assert artwork.name == "PDF artwork"
    assert {left.left, right.left} == {609600, 7315200}


def test_convert_pdf_preserves_the_full_page_scan_fallback(tmp_path):
    source = tmp_path / "scan.pdf"
    target = tmp_path / "scan.pptx"
    with pymupdf.open() as pdf:
        page = pdf.new_page(width=400, height=320)
        page.insert_image(page.rect, stream=_illustration())
        pdf.save(source)

    convert_pdf_to_pptx(source, target, max_pages=1)
    picture, = Presentation(target).slides[0].shapes
    assert picture.name == "PDF scanned page"
