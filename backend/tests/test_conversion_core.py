"""Conversion regressions: source evidence, actual computations, and delivered pages."""
from copy import deepcopy

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.db.base import Base
from app.db.models import PageRecord, ElementRecord
from app.ispec import build_ispecs_detailed, validate_ispec
from app.ispec.node_interaction import build_node_spec, validate_node_interaction


def page_payload(texts, page_no=1):
    return {"material_id": "mat_unfamiliar", "pages": [{
        "page_no": page_no, "title": "An unfamiliar lesson", "width": 9144000,
        "height": 6858000, "paragraphs": texts,
        "elements": [{"element_id": f"p{page_no}_e{i}", "kind": "text", "text": text,
                      "bbox": {"x": 100000, "y": 500000 + i * 400000, "w": 4000000, "h": 300000}}
                     for i, text in enumerate(texts)]}]}


def test_detail_uses_the_materials_rendered_page(monkeypatch):
    from app.api import routes_materials as routes
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    monkeypatch.setattr(routes, "_render_pages_payload", lambda _: [
        {"page_no": 1, "image_url": "renders/s01.png"}])
    with Session(engine) as db:
        db.add(PageRecord(id="pg_test", material_id="mat_test", page_no=1,
                          title="Own page", paragraphs=[], excerpt=""))
        db.commit()
        assert routes._slides(db, "mat_test")[0].image_url == "/api/v1/materials/mat_test/renders/s01.png"


def test_material_detail_accepts_native_chart_and_table_elements(monkeypatch):
    from app.api import routes_materials as routes
    engine = create_engine('sqlite://')
    Base.metadata.create_all(engine)
    monkeypatch.setattr(routes, '_render_pages_payload', lambda _: [])
    with Session(engine) as db:
        db.add(PageRecord(id='pg_chart', material_id='mat_chart', page_no=1, title='Native content', paragraphs=[], excerpt=''))
        for kind in ('chart', 'table', 'group'):
            db.add(ElementRecord(id=f'el_{kind}', material_id='mat_chart', page_id='pg_chart',
                                 page_no=1, element_id=f'p1_{kind}', kind=kind, name=kind))
        db.commit()
        assert [e.kind for e in routes._slides(db, 'mat_chart')[0].elements] == ['chart', 'group', 'table']


@pytest.mark.parametrize("texts", [
    ["s = 0.5 * a * t^2", "a = 2", "t = 3"],
    ["y = x + 2", "x = 3"],
    ["y = x + 1", "x = 2*t", "t = 3"],
    ["y = x⁵", "x = 2"],
    ["y = sqrt(x,2)", "x = 4"],
    ["y = __import__('os').system('echo unsafe')"],
    ["B = PᵀAP"],
    ["y = x*2", "x = 0.01"],
])
def test_raw_formula_text_stays_readable_without_an_automatic_spec(texts):
    payload = page_payload(texts)
    before = deepcopy(payload)
    result = build_ispecs_detailed(payload)
    assert result.ispecs == []
    assert result.recognition['found'] is False
    assert payload == before


def test_consistent_vector_mappings_remain_source_text_on_a_reordered_page():
    data = page_payload(["(1, 0) → (2, 1)", "(1, 1) → (3, 3)", "(1, -1) → (1, -1)"], page_no=7)
    before = deepcopy(data)
    result = build_ispecs_detailed(data)
    assert result.ispecs == []
    assert result.recognition['found'] is False
    assert data == before


def test_inconsistent_or_insufficient_mappings_are_not_activated():
    assert not build_ispecs_detailed(page_payload(["(1, 0) → (2, 1)"])).ispecs
    assert not build_ispecs_detailed(page_payload([
        "(1, 0) → (2, 1)", "(0, 1) → (1, 2)", "(1, 1) → (9, 9)"])).ispecs


def test_repeated_symbols_in_raw_formulas_do_not_create_shared_parameters():
    payload = page_payload(["s = a*t", "a = 2", "t = 3"])
    payload['pages'] += page_payload(["y = a*x", "a = 10", "x = 4"], page_no=2)['pages']
    result = build_ispecs_detailed(payload)
    assert result.ispecs == []
    assert result.shared_groups == []


def test_confirmed_formula_preserves_superscript_and_small_decimal():
    formula = 'y = x⁵'
    node = {'id': 'confirmed_formula', 'type': 'text', 'text': formula,
            'x': 12, 'y': 16, 'width': 120, 'height': 40,
            'interaction': {'kind': 'formula', 'formula': formula, 'defaults': {'x': 0.01}}}
    spec = build_node_spec(node, 7)
    assert spec is not None
    assert validate_ispec(spec) == []
    assert spec['generated_by'] == 'user'
    assert [(expression['id'], expression['expr']) for expression in spec['expressions']] == [('y', 'x ** 5')]
    parameter, = spec['parameters']
    assert parameter['id'] == 'x'
    assert parameter['source']['page'] == 7
    assert parameter['source']['status'] == 'confirmed'
    assert parameter['default'] == 0.01
    assert 'step' not in parameter or (parameter['default'] - parameter['min']) / parameter['step'] == pytest.approx(
        round((parameter['default'] - parameter['min']) / parameter['step']))


@pytest.mark.parametrize('formula', ["y = sqrt(x,2)", "y = __import__('os').system('echo unsafe')"])
def test_confirmed_formula_rejects_unsupported_calls(formula):
    with pytest.raises(ValueError, match='支持有限算术与白名单函数'):
        validate_node_interaction({'kind': 'formula', 'formula': formula})


def test_render_pipeline_preserves_a_four_by_three_deck(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from zipfile import ZipFile
    from app.api import routes_jobs
    source = tmp_path / 'portrait-free-name.pptx'
    with ZipFile(source, 'w') as archive:
        archive.writestr('ppt/presentation.xml', '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:sldSz cx="9144000" cy="6858000"/></p:presentation>')
    options = {}
    def capture(*args, **kwargs):
        options.update(kwargs)
    monkeypatch.setattr(routes_jobs, 'transition', lambda *args, **kwargs: None)
    monkeypatch.setattr(routes_jobs, 'render_for_material', capture)
    routes_jobs._render_pages(SimpleNamespace(commit=lambda: None), None,
        SimpleNamespace(id='mat_ratio', status='processing'), source)
    assert options['width'] == 1920
    assert options['height'] == 1440
    assert options['page_size_in'] == (10, 7.5)


def test_share_delivers_parsed_ispecs_instead_of_losing_them(monkeypatch):
    from app.api import routes_jobs, routes_publish
    spec = {"spec_version": "1.0", "object_id": "own_formula", "kind": "parametric",
            "parameters": [{"id": "x", "label": "x", "default": 2,
                            "source": {"page": 1, "element_id": "e1", "bbox": None,
                                       "status": "original", "excerpt": "x=2"}}],
            "expressions": [{"id": "answer", "expr": "x+3"}],
            "views": [{"type": "text", "template": "{{answer}}"}]}
    monkeypatch.setattr(routes_jobs, "read_ispec_payload", lambda _: {"ispecs": [spec]})
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    with Session(engine) as db:
        assert routes_publish._build_ispecs(db, "mat_unfamiliar") == [spec]


def test_failed_or_active_conversion_is_not_reupgraded_by_material_read():
    from app.api.routes_materials import should_upgrade_conversion
    assert should_upgrade_conversion(1, None, 'readable', True) is True
    assert should_upgrade_conversion(2, None, 'readable', True) is True
    assert should_upgrade_conversion(3, None, 'readable', True) is True
    assert should_upgrade_conversion(4, None, 'readable', True) is False
    assert should_upgrade_conversion(1, 'failed', 'readable', True) is False
    assert should_upgrade_conversion(1, 'extracting', 'readable', True) is False
    assert should_upgrade_conversion(1, None, 'failed', True) is False
    assert should_upgrade_conversion(1, None, 'processing', True) is False
    assert should_upgrade_conversion(1, None, 'readable', False) is False
