"""Static recognition artifacts do not synthesize advanced experiments."""

from app import settings
from app.api import routes_jobs
from app.documents import presentation


def test_legacy_static_page_layouts_do_not_create_advanced_scenes(tmp_path, monkeypatch):
    layouts = [
        {'page_no': 11, 'title': '各变各的，再相加', 'elements': [{'element_id': 'p11_s01', 'kind': 'text',
          'bbox': {'x': 1, 'y': 2, 'w': 3, 'h': 4}, 'text': '矩阵加法，先各算一遍再相加'}]},
        {'page_no': 13, 'title': '拿特征方向', 'elements': [{'element_id': 'p13_s01', 'kind': 'text',
          'bbox': {'x': 1, 'y': 2, 'w': 3, 'h': 4}, 'text': '特征分解，拿特征方向'}]},
        {'page_no': 23, 'title': '等价、相似、合同', 'elements': [{'element_id': 'p23_s01', 'kind': 'text',
          'bbox': {'x': 1, 'y': 2, 'w': 3, 'h': 4}, 'text': '等价、相似、合同：三种换基不能混'}]},
    ]
    material_id = 'mat_static_advanced'
    monkeypatch.setattr(routes_jobs, 'ISpec_DIR', tmp_path / 'ispecs')
    monkeypatch.setattr(settings, 'DATA_DIR', tmp_path)
    monkeypatch.setattr(presentation, 'read_document', lambda _: None)
    routes_jobs.write_ispec_payload(material_id, {'ispecs': [], 'page_layouts': layouts})

    assert presentation.apply_document_specs(material_id, []) == []
    assert routes_jobs.read_ispec_payload(material_id)['page_layouts'] == layouts
