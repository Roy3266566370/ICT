"""M6 任务 2：page_lab 融合 FigureScene、动态关系、视觉看图与 drag-handle 试运行测试。"""
from __future__ import annotations

from types import SimpleNamespace
import pytest

from app.ppt_ai.page_lab import (
    PAGE_LAB_VERSION,
    PageLabError,
    _summarize_figure_scenes,
    _summarize_relations,
    generate_page_lab,
    page_lab_cache_matches,
    validate_lab,
)


def test_figure_scene_and_relations_summary_strip_base64():
    scene_page = {
        "figure_scenes": {
            "img_1": {
                "image_data": "data:image/png;base64,HUGE_PAYLOAD",
                "objects": [
                    {"id": "b1", "kind": "arrow", "role": "basis", "label": "b₁", "color": "#0284c7", "start": [100, 300], "end": [220, 300]},
                    {"id": "b2", "kind": "arrow", "role": "basis", "label": "b₂", "color": "#c4622d", "start": [100, 300], "end": [180, 200]},
                ],
            }
        },
        "relations": [
            {"id": "rel_1", "kind": "basis_decompose", "enabled": True, "firstId": "b1", "secondId": "b2", "resultId": "v", "labelTemplate": "({a}, {b})"},
            {"id": "rel_disabled", "kind": "expr", "enabled": False, "targetId": "t1", "expression": "1"},
        ],
    }
    figs = _summarize_figure_scenes(scene_page)
    rels = _summarize_relations(scene_page)
    assert len(figs) == 2
    assert figs[0]["label"] == "b₁"
    assert "image_data" not in str(figs)
    assert len(rels) == 1
    assert rels[0]["kind"] == "basis_decompose"


def test_validate_lab_runs_arrow_polygon_formula_and_drag_handle():
    program = (
        "function render(input){"
        "var x=160+input.bx*60*Math.max(0.2,input.t),y=300-input.by*50;"
        "return {version:'ppt-ai.view.1',width:720,height:420,"
        "interactions:[{type:'drag-handle',id:'h_b2',label:'拖动 b2',x:x,y:y,xParam:'bx',yParam:'by',"
        "bounds:{xMin:160,xMax:400,yMin:120,yMax:300},valueRange:{x:[0,4],y:[0,3.6]}}],"
        "nodes:["
        "{id:'poly',type:'polygon',points:[[160,300],[280,300],[x+120,y],[x,y]],style:{fill:'#3b82f6',stroke:'#1d4ed8',strokeWidth:1.5,opacity:0.2}},"
        "{id:'vec',type:'arrow',x1:160,y1:300,x2:x,y2:y,label:'b2',style:{stroke:'#c4622d',strokeWidth:3}},"
        "{id:'eq',type:'formula',x:440,y:80,tex:'\\\\vec{v}=a\\\\vec{b}_1+b\\\\vec{b}_2',style:{fill:'#0f172a',fontSize:16}}"
        "]};}"
    )
    lab = validate_lab(
        {
            "title": "斜基变换演示",
            "summary": "拖动 b2 观察平行四边形分解变化",
            "params": [
                {"id": "bx", "label": "b2 横分量", "min": 0, "max": 4, "step": 0.1, "default": 1.5},
                {"id": "by", "label": "b2 纵分量", "min": 0, "max": 3.6, "step": 0.1, "default": 2.0},
            ],
            "public_params": ["bx", "by"],
            "timeline": {
                "duration_s": 6,
                "stops": [{"t": 0, "label": "起点"}, {"t": 0.5, "label": "展开"}, {"t": 1, "label": "完成"}],
            },
            "program": program,
        },
        probe=True,
    )
    assert lab["title"] == "斜基变换演示"
    assert len(lab["params"]) == 2


def test_validate_lab_rejects_drag_handle_with_unknown_param():
    program = (
        "function render(input){"
        "var x=160+input.bx*40+input.t*60;"
        "return {version:'ppt-ai.view.1',width:720,height:420,"
        "interactions:[{type:'drag-handle',id:'h_bad',x:x,y:200,xParam:'missing_param',"
        "bounds:{xMin:100,xMax:500,yMin:80,yMax:320},valueRange:{x:[0,4]}}],"
        "nodes:[{id:'vec',type:'arrow',x1:100,y1:200,x2:x,y2:200,style:{stroke:'#c4622d',strokeWidth:3}}]};}"
    )
    with pytest.raises(PageLabError, match="missing_param"):
        validate_lab(
            {
                "title": "非法手柄",
                "summary": "引用未定义参数",
                "params": [{"id": "bx", "label": "bx", "min": 0, "max": 4, "step": 0.1, "default": 1}],
                "timeline": {"duration_s": 4, "stops": [{"t": 0, "label": "开始"}, {"t": 1, "label": "结束"}]},
                "program": program,
            },
            probe=True,
        )


def test_generate_page_lab_passes_vision_image_and_falls_back_cleanly():
    captured: list[dict] = []

    class FakeClient:
        def __init__(self, *, vision_ok: bool):
            self._vision_ok = vision_ok
            self.settings = SimpleNamespace(llm_model="test-model")

        def available(self):
            return True

        def has_vision_target(self):
            return self._vision_ok

        def generate_json(self, task, payload, version, budget, **kwargs):
            budget.used_calls += 1
            captured.append({"payload": payload, "image_urls": kwargs.get("image_urls")})
            if task == "page_lab_vision_describe":
                return SimpleNamespace(data={
                    "page_status": "ready", "has_figure": True, "symbols": ["b₂"],
                    "visible_text": "b₂ is the second basis vector",
                }, model="test-vision")
            return SimpleNamespace(
                model="test-model",
                finish_reason="stop",
                data={
                    "title": "视觉融合演示",
                    "summary": "随时间展示向量伸缩",
                    "params": [{"id": "gain", "label": "增益", "min": 0.5, "max": 2.0, "step": 0.1, "default": 1.0}],
                    "public_params": ["gain"],
                    "timeline": {"duration_s": 5, "stops": [{"t": 0, "label": "初始"}, {"t": 1, "label": "终点"}]},
                    "program": (
                        "function render(input){var x=100+input.t*input.gain*180;"
                        "return {version:'ppt-ai.view.1',width:720,height:420,interactions:[],"
                        "nodes:[{id:'v',type:'arrow',x1:100,y1:210,x2:x,y2:210,label:'v',style:{stroke:'#2563eb',strokeWidth:3}}]};}"
                    ),
                }
            )

    context = {
        "material_title": "线性代数",
        "page_no": 1,
        "page_title": "基变换",
        "page_text": "One displacement, two coordinate systems",
        "figure_summary": [{"id": "b2", "kind": "arrow", "label": "b₂"}],
        "relations_summary": [{"id": "rel_1", "kind": "basis_decompose"}],
        "_image_data_uri": "data:image/jpeg;base64,FAKE_IMG",
    }

    # 1. 视觉模型可用：传递 image_urls，且 payload["page"] 中不含内部 _image_data_uri
    lab_vision = generate_page_lab(context, client=FakeClient(vision_ok=True))
    assert lab_vision["version"] == PAGE_LAB_VERSION
    assert captured[-2]["image_urls"] == ["data:image/jpeg;base64,FAKE_IMG"]
    assert captured[-1]["image_urls"] is None
    assert lab_vision["verification"]["visual_brief_used"] is True
    assert lab_vision["verification"]["ai_proposal"]["vision_model"] == "test-vision"
    assert "_image_data_uri" not in captured[-1]["payload"]["page"]
    assert captured[-1]["payload"]["page"]["figure_summary"][0]["id"] == "b2"

    # 2. 视觉模型未配置：平滑降级为纯文本（image_urls 为 None），仍保留 figure_summary 与 relations_summary
    lab_text = generate_page_lab(context, client=FakeClient(vision_ok=False))
    assert lab_text["version"] == PAGE_LAB_VERSION
    assert lab_text["verification"]["visual_brief_used"] is False
    assert captured[-1]["image_urls"] is None
    assert captured[-1]["payload"]["page"]["relations_summary"][0]["kind"] == "basis_decompose"

    scan = {"page_no": 2, "page_title": "第 2 页", "_image_data_uri": context["_image_data_uri"]}
    lab_scan = generate_page_lab(scan, client=FakeClient(vision_ok=True))
    assert lab_scan["data_origin"] == "sample"
    assert captured[-1]["payload"]["page"]["visual_figure_brief"]["visible_text"] == "b₂ is the second basis vector"


@pytest.mark.parametrize(("title", "opening"), [
    ("目录", ""),
    ("Table of Contents", ""),
    ("CHAPTER 02", ""),
    ("Thanks for listening", ""),
    ("度量一个变化", "02\nCHAPTER 02\n"),
])
def test_navigation_page_skips_templates_and_model(title, opening):
    def unexpected_call():
        pytest.fail("Page suitability must be checked before using a model")

    context = {"page_no": 2, "page_title": title, "page_text": opening + "正态分布、均值与标准差、概率密度函数"}
    with pytest.raises(PageLabError, match="换到.*正文"):
        generate_page_lab(context, client=SimpleNamespace(available=unexpected_call))


def test_image_only_page_without_readable_visual_evidence_skips_text_generation():
    client = SimpleNamespace(available=lambda: True, has_vision_target=lambda: False)
    context = {"page_no": 3, "page_title": "第 3 页", "_image_data_uri": "data:image/jpeg;base64,SCAN"}
    with pytest.raises(PageLabError, match="原页.*补充"):
        generate_page_lab(context, client=client)


def test_image_only_page_ignores_an_old_single_pass_experiment():
    context = {"page_no": 3, "page_title": "第 3 页", "_image_data_uri": "data:image/jpeg;base64,SCAN"}
    assert not page_lab_cache_matches({"generator": {"pipeline": "single_pass_multimodal"}}, context, "deck")
    assert page_lab_cache_matches({"generator": {"pipeline": "vision_describe+text_code"}}, context, "deck")


@pytest.mark.parametrize("visual_status", ["navigation", "insufficient"])
def test_scan_without_a_teaching_mechanism_stops_after_visual_assessment(visual_status):
    calls = []

    def generate(task, _payload, _version, _budget, **kwargs):
        calls.append(task)
        assert kwargs["image_urls"] == ["data:image/jpeg;base64,SCAN"]
        if task != "page_lab_vision_describe":
            pytest.fail("The visual assessment should have ended generation")
        return SimpleNamespace(data={"page_status": visual_status}, model="test-vision")

    context = {"page_no": 3, "_image_data_uri": "data:image/jpeg;base64,SCAN"}
    client = SimpleNamespace(available=lambda: True, has_vision_target=lambda: True, generate_json=generate,
                             _active_target=lambda role: ("maas", "same-model", "https://example.invalid"))
    with pytest.raises(PageLabError, match="换到.*正文|原页.*补充"):
        generate_page_lab(context, client=client)
    assert calls == ["page_lab_vision_describe"]


def test_model_can_decline_an_unfamiliar_page_without_trying_to_generate_code_again():
    calls = []

    def generate(task, *_args, **_kwargs):
        calls.append(task)
        return SimpleNamespace(data={"page_status": "insufficient"})

    context = {"page_no": 4, "page_title": "Transit operations", "page_text": "This work was supported by our partners."}
    client = SimpleNamespace(available=lambda: True, has_vision_target=lambda: False, generate_json=generate)
    with pytest.raises(PageLabError, match="原页.*补充"):
        generate_page_lab(context, client=client)
    assert calls == ["page_lab"]


def test_collect_page_context_loads_rendered_page_image_from_manifest_and_fallback(tmp_path, monkeypatch):
    import json
    from PIL import Image
    from app import render as render_pkg
    from app.db.models import ElementRecord, PageRecord
    from app.documents import store
    from app.ppt_ai.page_lab import collect_page_context

    renders_root = tmp_path / "renders"
    monkeypatch.setattr(render_pkg, "RENDERS_DIR", renders_root)
    monkeypatch.setattr(store, "read_document", lambda _: None)

    mat_id = "mat_vision_ctx"
    pdir = renders_root / mat_id / "pages"
    pdir.mkdir(parents=True)
    Image.new("RGB", (640, 360), (20, 90, 180)).save(pdir / "s01.png")
    Image.new("RGB", (640, 360), (180, 40, 40)).save(pdir / "s02_v2.png")
    Image.new("RGB", (640, 360), (240, 240, 240)).save(pdir / "s02_erased.png")
    Image.new("RGB", (640, 360), (30, 140, 60)).save(pdir / "s03.png")

    (renders_root / mat_id / "render.json").write_text(
        json.dumps(
            {
                "pages": [
                    {"page_no": 1, "file": "pages/s01.png"},
                    {"page_no": 2, "file": "pages/s02_v2.png", "erased_file": "pages/s02_erased.png"},
                ]
            }
        ),
        encoding="utf-8",
    )

    class FakeDB:
        def __init__(self, page_no: int):
            self.page_no = page_no
            self.calls = 0

        def scalars(self, _):
            self.calls += 1
            if self.calls == 1:
                return [PageRecord(material_id=mat_id, page_no=self.page_no, title=f"第{self.page_no}页", paragraphs=["内容"])]
            return [ElementRecord(material_id=mat_id, page_no=self.page_no, text="示例公式 y = ax + b")]

    # 1. 从 render.json 读取整页截图（包含修订版本号 s02_v2.png）
    ctx1 = collect_page_context(FakeDB(1), mat_id, 1, "测试课件")
    assert ctx1["_image_data_uri"].startswith("data:image/jpeg;base64,")
    ctx2 = collect_page_context(FakeDB(2), mat_id, 2, "测试课件")
    assert ctx2["_image_data_uri"].startswith("data:image/jpeg;base64,")
    assert ctx2["_image_data_uri"] != ctx1["_image_data_uri"]

    # 2. render.json 未登记第 3 页时，兜底扫描 pages/s03.png
    ctx3 = collect_page_context(FakeDB(3), mat_id, 3, "测试课件")
    assert ctx3["_image_data_uri"].startswith("data:image/jpeg;base64,")

    # 3. scene_page 重排页码（source_page_no=1）时按原稿页取图
    monkeypatch.setattr(
        store,
        "read_document",
        lambda _: {"pages": [{"page_no": 2, "source_page_no": 1, "nodes": [{"type": "text", "text": "重排页"}]}]},
    )
    ctx_reordered = collect_page_context(FakeDB(2), mat_id, 2, "测试课件")
    assert ctx_reordered["_image_data_uri"] == ctx1["_image_data_uri"]

    # 4. 只有擦除图、没有原页图时不误读擦除图
    (pdir / "s04_erased.png").write_bytes((pdir / "s02_erased.png").read_bytes())
    monkeypatch.setattr(store, "read_document", lambda _: None)
    ctx4 = collect_page_context(FakeDB(4), mat_id, 4, "测试课件")
    assert "_image_data_uri" not in ctx4

