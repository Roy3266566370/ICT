"""手写圈选识别：栅格化、LaTeX 子集转换与拒绝路径。"""
from __future__ import annotations

from contextlib import nullcontext
from types import SimpleNamespace

from app.labs import extract, ink


def test_formula_ocr_uses_models_from_persistent_data(tmp_path, monkeypatch):
    package = tmp_path / 'site-packages' / 'rapid_latex_ocr'
    package.mkdir(parents=True)
    (package / 'config.yaml').write_text('max_width: 672\n', encoding='utf-8')
    monkeypatch.setattr(extract, 'find_spec', lambda name: SimpleNamespace(origin=str(package / '__init__.py')))
    monkeypatch.setattr(extract, 'DATA_DIR', tmp_path / 'data', raising=False)
    model_dir = tmp_path / 'data' / 'ocr-models' / 'rapid-latex-ocr'
    model_dir.mkdir(parents=True)
    for filename in ('image_resizer.onnx', 'encoder.onnx', 'decoder.onnx', 'tokenizer.json'):
        (model_dir / filename).touch()

    paths = extract._local_latex_paths()

    assert paths['available'] is True
    assert paths['encoder_path'] == model_dir / 'encoder.onnx'
    assert paths['config_path'] == package / 'config.yaml'


def test_ink_rasterizes_and_returns_latex_and_expression(monkeypatch):
    seen: dict[str, object] = {}

    def fake_ocr(image, *, loose=False):
        seen["size"] = image.size
        seen["loose"] = loose
        return "x^{2}+1"

    monkeypatch.setattr(ink, "_math_ocr", fake_ocr)
    points = [[index * 10, 20 + (index % 3) * 8] for index in range(12)]
    result = ink.ink_to_formula([{"points": points, "width": 2.5}])

    assert result["supported"] is True
    assert result["latex"] == "x^{2}+1"
    assert result["node_type"] == "functionSource"
    assert result["expression"] and "x^2" in result["expression"]
    assert seen["loose"] is True
    assert seen["size"] != (0, 0)


def test_ink_rejects_unavailable_ocr_bad_coordinates_and_sparse_strokes(monkeypatch):
    monkeypatch.setattr(ink, "_math_ocr", lambda image, *, loose=False: None)
    monkeypatch.setattr(ink, "checkout_rapid_ocr", lambda: nullcontext(lambda *args, **kwargs: (None, [])), raising=False)
    dense = [{"points": [[index * 6, (index % 4) * 5] for index in range(12)], "width": 2}]
    no_ocr = ink.ink_to_formula(dense)
    assert no_ocr["supported"] is False
    assert "识别" in no_ocr["reason"]

    bad = ink.ink_to_formula([{"points": [[float("nan"), 0]], "width": 2}])
    assert bad["supported"] is False

    sparse = ink.ink_to_formula([{"points": [[0, 0], [20, 20]], "width": 2}])
    assert sparse["supported"] is False
    assert "稀疏" in sparse["reason"]


def test_ink_uses_single_line_ocr_only_for_reliable_arithmetic(monkeypatch):
    lines = iter([['X+1', 0.85], ['X+1', 0.55], ['X2+1', 0.98], ['hello+1', 0.99]])
    monkeypatch.setattr(ink, '_ink2latex_recognize', lambda strokes: None)
    monkeypatch.setattr(ink, '_math_ocr', lambda image, *, loose=False: None)

    def recognize(image, *, use_det, use_cls, use_rec):
        assert not use_det and not use_cls and use_rec
        return [next(lines)], []

    monkeypatch.setattr(ink, 'checkout_rapid_ocr', lambda: nullcontext(recognize), raising=False)
    strokes = [{"points": [[index * 6, (index % 4) * 5] for index in range(12)], "width": 3}]

    result = ink.ink_to_formula(strokes)
    assert result['supported'] is True
    assert result['expression'].replace(' ', '') == 'x+1'
    assert result['recognition_method'] == 'rapidocr_line'
    for _ in range(3):
        assert ink.ink_to_formula(strokes)['supported'] is False


def test_symbol_only_ocr_hallucination_is_rejected(monkeypatch):
    dense = [{"points": [[index * 6, (index % 4) * 5] for index in range(12)], "width": 2}]
    for hallucination in (r"\mathbf{\nabla}\times\mathbf{\nabla}", r"{\mathcal{N}}\subset{\mathcal{N}}"):
        monkeypatch.setattr(ink, "_math_ocr", lambda image, *, loose=False, value=hallucination: value)
        result = ink.ink_to_formula(dense)
        assert result["supported"] is False


def test_matrix_and_latex_fallback_nodes(monkeypatch):
    dense = [{"points": [[index * 6, (index % 4) * 5] for index in range(12)], "width": 2}]
    monkeypatch.setattr(ink, "_math_ocr", lambda image, *, loose=False: r"\begin{pmatrix}1 & 2 \\ 3 & 4\end{pmatrix}")
    matrix = ink.ink_to_formula(dense)
    assert matrix["supported"] is True
    assert matrix["node_type"] == "matrixSource"
    assert matrix["matrix"] == {"a": 1.0, "b": 2.0, "c": 3.0, "d": 4.0}

    assert ink.latex_to_node(r"\int_0^1 x \, dx")["node_type"] == "latexNote"
    assert ink.latex_to_node(r"\lim_{x\to 0} \frac{\sin x}{x}")["node_type"] == "latexNote"
    assert ink.latex_to_node("x^{2}+1")["node_type"] == "functionSource"


def test_latex_subset_converts_to_frontend_expression():
    assert ink.latex_to_expression("x^{2}+1") and "x^2" in ink.latex_to_expression("x^{2}+1")
    assert ink.latex_to_expression(r"\frac{1}{x+1}")
    assert ink.latex_to_expression(r"\sqrt{x^2+1}")
    assert ink.latex_to_expression(r"\sin x") == "sin(x)"
    assert ink.latex_to_expression(r"\pi x") and "pi" in ink.latex_to_expression(r"\pi x")


def test_y_prefix_parameters_and_inverse_trig_are_supported():
    squared = ink.latex_to_expression(r"y = x^{2}+1")
    assert squared and "x^2" in squared
    assert ink.latex_to_expression(r"f(x) = \sin x") == "sin(x)"
    assert ink.latex_to_expression(r"f\left(x\right)=\arctan x") == "atan(x)"
    assert ink.latex_to_expression(r"y = \arctan x") == "atan(x)"
    parametrized = ink.latex_to_expression(r"a x^{2}+b")
    assert parametrized and "a" in parametrized and "b" in parametrized
    assert ink.latex_to_expression(r"y = x + y") is None


def test_integrals_subscripts_and_multi_variable_are_not_guessed():
    assert ink.latex_to_expression(r"\int_0^1 x \, dx") is None
    assert ink.latex_to_expression("x_{1}") is None
    assert ink.latex_to_expression("y^{2}+x") is None
    assert ink.latex_to_expression("") is None


def test_ink_stroke_normalization_and_ink2latex_dispatch(monkeypatch):
    strokes = [
        {"points": [[10, 10], [20, 20], [30, 30], [40, 40]], "width": 2.4},
        {"points": [[40, 10], [30, 20], [20, 30], [10, 40]], "width": 2.4},
    ]
    norm = ink.normalize_stroke_sequence(strokes)
    assert len(norm) == 2
    assert norm[0][0] == (0.0, 0.0)
    assert norm[0][-1] == (1.0, 1.0)

    monkeypatch.setattr(ink, "_ink2latex_recognize", lambda _s: r"x^2 + 1")
    result = ink.ink_to_formula(strokes)
    assert result["supported"] is True
    assert result["recognition_method"] == "ink2latex"
    assert result["node_type"] == "functionSource"

    # ink2latex 不可用时无缝回退到栅格 OCR
    monkeypatch.setattr(ink, "_ink2latex_recognize", lambda _s: None)
    monkeypatch.setattr(ink, "_math_ocr", lambda _img, loose=False: r"\sin(x)")
    fallback = ink.ink_to_formula(strokes)
    assert fallback["supported"] is True
    assert fallback["recognition_method"] == "raster_ocr"
    assert fallback["expression"] == "sin(x)"


def test_migrated_workshop_ink_and_408_routes_work(tmp_path, monkeypatch):
    """验证从旧 routes_labs 迁入 routes_workshop 的两个现役接口保持完全兼容，且旧 /labs 路由已下线。"""
    from fastapi.testclient import TestClient

    from app.db.session import reset_engine_cache
    from app.main import create_app
    from app.settings import get_settings

    monkeypatch.setenv("DATABASE_URL", "sqlite:///" + (tmp_path / "ink-408.db").as_posix())
    monkeypatch.setenv("SESSION_COOKIE_SECURE", "false")
    get_settings.cache_clear()
    reset_engine_cache()
    monkeypatch.setattr(ink, "_ink2latex_recognize", lambda _s: r"x^2 + 1")

    try:
        with TestClient(create_app()) as client:
            session_res = client.post("/api/v1/sessions")
            assert session_res.status_code in (200, 201)

            strokes = [{"points": [[i * 6, (i % 4) * 5] for i in range(12)], "width": 2.4}]
            ink_res = client.post("/api/v1/workshop/ink-to-node", json={"strokes": strokes})
            assert ink_res.status_code == 200
            assert ink_res.json()["data"]["supported"] is True

            alias_res = client.post("/api/v1/labs/ink/extract", json={"strokes": strokes})
            assert alias_res.status_code == 200
            assert alias_res.json()["data"]["supported"] is True

            eval_res = client.post(
                "/api/v1/labs/408/evaluate",
                json={
                    "subject": "operating_system",
                    "text": "页面访问序列为 1,2,3,4,1,2,5,1,2,3,4,5，物理块数为3，采用 FIFO 置换算法，求缺页次数。",
                },
            )
            assert eval_res.status_code == 200
            eval_data = eval_res.json()["data"]
            assert eval_data["subject"] == "operating_system"
            assert eval_data["status"] == "ready"
            assert eval_data["answer"]

            # 旧题目实验室列表路由已彻底下线
            legacy_res = client.get("/api/v1/labs")
            assert legacy_res.status_code == 404
    finally:
        get_settings.cache_clear()
        reset_engine_cache()
