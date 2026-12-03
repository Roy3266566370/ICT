from io import BytesIO
from pathlib import Path

import pytest
from PIL import Image, ImageDraw
from pptx import Presentation
from pptx.enum.shapes import MSO_CONNECTOR, MSO_SHAPE_TYPE
from pptx.util import Pt

from app.documents import layers, store
from app.documents.importer import import_document
from app.documents.pptx_export import export_pptx


def _transparent_deck(path, rectangles, *, pages=1, crop=None, rotation=0):
    image = Image.new('RGBA', (400, 200))
    draw = ImageDraw.Draw(image)
    for rectangle in rectangles:
        draw.rectangle(rectangle, fill='red')
    blob = BytesIO()
    image.save(blob, format='PNG')
    deck = Presentation()
    deck.slide_width, deck.slide_height = Pt(400), Pt(200)
    for _ in range(pages):
        slide = deck.slides.add_slide(deck.slide_layouts[6])
        picture = slide.shapes.add_picture(blob, Pt(0), Pt(0), Pt(400), Pt(200))
        for side, value in (crop or {}).items():
            setattr(picture, f'crop_{side}', value)
        picture.rotation = rotation
    deck.save(path)
    return blob.getvalue()


def test_real_matrix_deck_releases_transparent_pictures_but_keeps_background_locked(tmp_path):
    source = Path(__file__).resolve().parents[2] / '用空间视角理解矩阵运算.pptx'
    if not source.is_file():
        pytest.skip('optional real-deck fixture is absent')
    document = import_document(source, source.stem, asset_root=tmp_path, expand_groups=True)
    slide1, slide4 = document['pages'][0], document['pages'][3]
    for page, name in ((slide1, '图片 3'), (slide4, '图片 394')):
        figure = next(node for node in page['nodes'] if node['name'] == name)
        assert not figure['locked']
        assert figure['x'] > page['width'] / 2
        assert figure['width'] / page['width'] < .45
        assert figure['height'] / page['height'] < (.55 if page is slide1 else .60)
        assert figure['crop']['left'] > .5
        assert figure['base_crop'] == figure['crop']
    background = next(node for node in slide1['nodes'] if node['name'] == '矩形 1')
    assert background['locked']


def test_existing_crop_composes_with_tight_trim_and_moved_pptx_export(tmp_path):
    source = tmp_path / 'cropped.pptx'
    blob = _transparent_deck(source, [(0, 0, 49, 199), (200, 70, 299, 129)], crop={'left': .25})
    document = import_document(source, 'Cropped', asset_root=tmp_path / 'native')
    page = document['pages'][0]
    node, = page['nodes']
    assert not node['locked']
    assert node['crop'] == pytest.approx({'left': .495, 'top': .34, 'right': .245, 'bottom': .34})
    assert (node['x'], node['y'], node['width'], node['height']) == pytest.approx((130.6666667, 68, 138.6666667, 64))
    assert node['base_x'] == node['x']
    assert (tmp_path / 'native' / 'p01' / node['native_file']).read_bytes() == blob

    node['x'] += 12
    page['modified'] = True
    output = Presentation(BytesIO(export_pptx('material', source, document)))
    picture, = output.slides[0].shapes
    assert (picture.left.pt, picture.top.pt) == pytest.approx((142.6666667, 68), abs=.001)
    assert picture.crop_left == pytest.approx(.495)
    assert picture.crop_right == pytest.approx(.245)


def test_separate_blocks_can_be_deleted_independently_in_pptx_export(tmp_path):
    source = tmp_path / 'split.pptx'
    _transparent_deck(source, [(40, 30, 139, 89), (260, 110, 359, 169)])
    document = import_document(source, 'Split', asset_root=tmp_path / 'native')
    page = document['pages'][0]
    first, second = page['nodes']
    assert first['split_from_shape_id'] == second['split_from_shape_id'] == first['source_shape_id']
    assert second.get('source_shape_id') is None
    assert first['native_file'] == second['native_file']
    assert not first['locked'] and not second['locked']
    assert first['x'] < 40 < first['x'] + first['width'] < second['x']
    assert second['x'] == pytest.approx(258, abs=3)
    assert second['y'] == pytest.approx(108, abs=3)

    exported = Presentation(BytesIO(export_pptx('material', source, document)))
    assert len(exported.slides[0].shapes) == 2
    first['deleted'] = True
    page['modified'] = True
    output = Presentation(BytesIO(export_pptx('material', source, document)))
    survivor, = output.slides[0].shapes
    assert (survivor.left.pt, survivor.top.pt, survivor.width.pt, survivor.height.pt) == pytest.approx(
        (second['x'], second['y'], second['width'], second['height']), abs=.001)
    assert survivor.crop_left == pytest.approx(second['crop']['left'], abs=.00001)


def test_split_picture_export_preserves_an_unedited_native_group(tmp_path):
    source = tmp_path / 'group-and-split.pptx'
    _transparent_deck(source, [(40, 30, 139, 89), (260, 110, 359, 169)])
    deck = Presentation(source)
    group = deck.slides[0].shapes.add_group_shape()
    group.shapes.add_connector(MSO_CONNECTOR.STRAIGHT, Pt(5), Pt(5), Pt(30), Pt(25))
    group.shapes.add_connector(MSO_CONNECTOR.STRAIGHT, Pt(30), Pt(25), Pt(50), Pt(5))
    group_id = group.shape_id
    deck.save(source)

    document = import_document(source, 'Group and split', asset_root=tmp_path / 'native', expand_groups=True)
    page = document['pages'][0]
    pieces = [node for node in page['nodes'] if node.get('split_from_shape_id')]
    assert len(pieces) == 2
    pieces[1]['hidden'] = True
    page['modified'] = True
    output = Presentation(BytesIO(export_pptx('material', source, document)))
    picture, original_group = output.slides[0].shapes
    assert picture.shape_type == MSO_SHAPE_TYPE.PICTURE
    assert original_group.shape_type == MSO_SHAPE_TYPE.GROUP
    assert original_group.shape_id == group_id
    assert len(original_group.shapes) == 2


def test_version_eight_upgrades_unedited_pages_only(tmp_path, monkeypatch):
    source = tmp_path / 'source.pptx'
    _transparent_deck(source, [(40, 30, 139, 89), (260, 110, 359, 169)], pages=2)
    monkeypatch.setattr(layers, 'document_root', lambda _: tmp_path)
    monkeypatch.setattr(store, 'document_root', lambda _: tmp_path)
    monkeypatch.setattr(layers, 'working_path', lambda _: tmp_path / 'missing.pptx')
    original = import_document(source, 'Legacy')
    original['native_import_version'] = 8
    edited = original['pages'][1]
    edited['modified'] = True
    edited['nodes'][0]['x'] = 13
    store.write_document('material', original)

    document = layers.ensure_document('material', 'Legacy')
    first, second = document['pages']
    assert document['native_import_version'] == 9
    assert len(first['nodes']) == 2
    assert all(not node['locked'] and node['width'] < 115 for node in first['nodes'])
    unchanged, = second['nodes']
    assert unchanged['x'] == 13 and unchanged['width'] == 400 and unchanged['locked']
    assert 'crop' not in unchanged


@pytest.mark.parametrize(('rectangles', 'rotation'), [([(0, 0, 399, 199)], 0), ([(40, 30, 139, 89)], 22)])
def test_opaque_full_page_and_rotated_pictures_keep_original_geometry(tmp_path, rectangles, rotation):
    source = tmp_path / 'original.pptx'
    _transparent_deck(source, rectangles, rotation=rotation)
    document = import_document(source, 'Original', asset_root=tmp_path / 'native')
    node, = document['pages'][0]['nodes']
    assert node['locked']
    assert (node['x'], node['y'], node['width'], node['height']) == (0, 0, 400, 200)
    assert 'crop' not in node
