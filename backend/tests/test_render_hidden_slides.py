from pathlib import Path

from app.render import engine_libreoffice


def test_libreoffice_pdf_filter_exports_hidden_slides(tmp_path: Path, monkeypatch) -> None:
    """隐藏页必须参与 PDF 导出，否则原稿页数与渲染页数不一致。"""

    source = tmp_path / "deck.pptx"
    source.write_bytes(b"PK\x03\x04")
    work_dir = tmp_path / "work"
    work_dir.mkdir()
    captured: dict[str, list[str]] = {}

    class Completed:
        returncode = 0
        stderr = b""

    def fake_run(command, **kwargs):
        captured["command"] = list(command)
        (work_dir / f"{source.stem}.pdf").write_bytes(b"%PDF-1.4\n")
        return Completed()

    monkeypatch.setattr(engine_libreoffice.subprocess, "run", fake_run)

    pdf_path = engine_libreoffice._convert_to_pdf("soffice", source, work_dir, 30)

    assert pdf_path.is_file()
    filter_arg = captured["command"][captured["command"].index("--convert-to") + 1]
    assert filter_arg.startswith("pdf:impress_pdf_Export:")
    assert '"ExportHiddenSlides"' in filter_arg
    assert '"value":"true"' in filter_arg
