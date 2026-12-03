from app import project_package


def test_project_package_limit_covers_large_real_decks() -> None:
    """75 页真实课件导出的 .xsproj 可达 90MB+，导入上限必须不低于 200MB。"""

    assert project_package.MAX_PACKAGE_BYTES >= 200 * 1024 * 1024
    assert project_package.MAX_PACKAGE_UNZIPPED_BYTES >= project_package.MAX_PACKAGE_BYTES
