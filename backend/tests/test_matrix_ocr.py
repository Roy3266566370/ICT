"""Matrix screenshots stay usable as source images in legacy decks."""
from base64 import b64encode
from zipfile import ZipFile

import pytest

from app.documents.presentation import public_document
from app.documents.scene_recognition import build_scene_specs
from app.documents.store import validate_patch


@pytest.mark.parametrize('name', ['image5.png', 'image14.png', 'image34.png', 'image35.png'])
def test_matrix_screenshots_remain_images_without_automatic_interaction(repo_root, name):
    with ZipFile(repo_root / '用空间视角理解矩阵运算.pptx') as archive:
        png = archive.read(f'ppt/media/{name}')
    image_data = 'data:image/png;base64,' + b64encode(png).decode('ascii')
    node = {'id': 'matrix_screenshot', 'type': 'image', 'x': 30, 'y': 40,
            'width': 200, 'height': 160, 'image_data': image_data}
    page = {'page_no': 7, 'width': 960, 'height': 540, 'nodes': [node]}

    assert build_scene_specs(page, 'matrix_screenshot_test') == []

    public = public_document({'pages': [page]})
    public_node, = public['pages'][0]['nodes']
    assert public_node['type'] == 'image'
    assert public_node['image_data'] == image_data
    assert 'interaction' not in public_node


def test_legacy_matrix_cell_metadata_is_excluded_from_public_image_and_editable_fields():
    matrix_ocr = {'matrices': [{'values': [[2, 1], [1, 2]], 'cells': [
        {'row': 0, 'col': 0, 'bbox': [.26, .31, .11, .15]},
        {'row': 0, 'col': 1, 'bbox': [.61, .31, .11, .15]},
        {'row': 1, 'col': 0, 'bbox': [.26, .61, .11, .15]},
        {'row': 1, 'col': 1, 'bbox': [.61, .61, .11, .15]},
    ]}]}
    node = {'id': 'legacy_matrix', 'type': 'image', 'matrix_ocr': matrix_ocr}

    public = public_document({'pages': [{'page_no': 7, 'nodes': [node]}]})
    public_node, = public['pages'][0]['nodes']
    assert public_node['id'] == 'legacy_matrix'
    assert public_node['type'] == 'image'
    assert 'matrix_ocr' not in public_node
    with pytest.raises(ValueError, match='不可编辑字段'):
        validate_patch({'matrix_ocr': matrix_ocr})
