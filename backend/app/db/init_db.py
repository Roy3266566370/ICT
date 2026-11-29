"""幂等建表（T7 验收 1：9 张表可重复初始化不报错）。

首版不引入 Alembic，统一用 ``Base.metadata.create_all``（§2.1.5）；
``create_all`` 自带 ``checkfirst`` 语义，重复调用不会报错、不会丢数据。

账号三表（``C-MODEL@1``）也由这里注册到 ``Base.metadata``：Alembic 基线只覆盖
这三张表，存量业务表继续走 ``create_all``，两条路径靠 ``checkfirst`` 互不冲突。
"""

from __future__ import annotations

import logging

from sqlalchemy import Engine, inspect, text

from . import account_models as _account_models  # noqa: F401  注册账号三表到 Base.metadata
from . import models as _models  # noqa: F401  仅为注册存量表到 Base.metadata
from . import ppt_ai_models as _ppt_ai_models  # noqa: F401  注册 PPT AI 七表
from .account_models import ACCOUNT_TABLE_NAMES
from .base import Base
from .models import PLAZA_TABLE_NAMES, TABLE_NAMES
from .ppt_ai_models import PPT_AI_TABLE_NAMES
from .session import get_engine

logger = logging.getLogger(__name__)

#: 建表完整性校验覆盖的表名：存量基线 + 账号三表 + PPT AI 七表。
REQUIRED_TABLE_NAMES: tuple[str, ...] = (
    tuple(TABLE_NAMES) + tuple(ACCOUNT_TABLE_NAMES) + PLAZA_TABLE_NAMES + tuple(PPT_AI_TABLE_NAMES)
)

#: ``create_all`` 只建缺失的表，**不会**给已有表补列；这里登记后续追加的列。
#: DDL 同时兼容 SQLite 与 MySQL 8（NOT NULL + 空串默认值）。
PROFILE_ADDED_COLUMNS: dict[str, str] = {
    "phone": "VARCHAR(32) NOT NULL DEFAULT ''",
}

#: ``ppt_ai_branches`` 的分支用途与学习元数据；老库升级用（SQLite/MySQL 均可用）。
PPT_AI_ADDED_COLUMNS: dict[str, str] = {
    "kind": "VARCHAR(16) NOT NULL DEFAULT 'candidate'",
    "title": "VARCHAR(200) NOT NULL DEFAULT ''",
    "learning_json": "JSON",
    "overrides_json": "JSON",
}


#: ``sessions`` 追加账号绑定列（可空，兼容匿名访客与老库升级）。
SESSION_ADDED_COLUMNS: dict[str, str] = {
    "user_id": "VARCHAR(64)",
}


def _merge_duplicate_workspace_sessions(engine: Engine) -> None:
    """把同一账号的历史重复工作空间并入最早一条，为唯一索引扫清数据。

    重复行本身保留为匿名空壳（``user_id=NULL``）而不是硬删除：这样即便未来新增
    了未被元数据覆盖的审计/统计引用，也不会因外键或历史报表断链；用户资产统一迁
    到 ``primary_id`` 后，唯一约束只关心账号绑定列。
    """

    inspector = inspect(engine)
    if "sessions" not in inspector.get_table_names():
        return
    available_tables = set(inspector.get_table_names())
    sessions_table = Base.metadata.tables["sessions"]
    with engine.begin() as connection:
        rows = connection.execute(
            sessions_table.select()
            .where(sessions_table.c.user_id.is_not(None))
            .order_by(sessions_table.c.user_id, sessions_table.c.created_at, sessions_table.c.id)
        ).mappings().all()
        groups: dict[str, list[str]] = {}
        for row in rows:
            groups.setdefault(str(row["user_id"]), []).append(str(row["id"]))

        for session_ids in groups.values():
            if len(session_ids) < 2:
                continue
            primary_id, duplicate_ids = session_ids[0], session_ids[1:]
            for table in Base.metadata.tables.values():
                if table.name not in available_tables or table.name == "living_progress":
                    continue
                column = table.c.get("session_id")
                if column is not None:
                    connection.execute(
                        table.update().where(column.in_(duplicate_ids)).values(session_id=primary_id)
                    )

            progress = Base.metadata.tables.get("living_progress")
            if progress is not None and progress.name in available_tables:
                duplicate_progress = connection.execute(
                    progress.select()
                    .where(progress.c.session_id.in_(duplicate_ids))
                ).mappings().all()
                share_ids = sorted({str(row["share_id"]) for row in duplicate_progress})
                for share_id in share_ids:
                    merged_rows = connection.execute(
                        progress.select()
                        .where(
                            progress.c.share_id == share_id,
                            progress.c.session_id.in_([primary_id, *duplicate_ids]),
                        )
                        .order_by(progress.c.created_at, progress.c.id)
                    ).mappings().all()
                    if not merged_rows:
                        continue
                    blocks: dict[str, object] = {}
                    for row in merged_rows:
                        if isinstance(row["blocks"], dict):
                            blocks.update(row["blocks"])
                    keeper = merged_rows[0]
                    connection.execute(
                        progress.update()
                        .where(progress.c.id == keeper["id"])
                        .values(
                            session_id=primary_id,
                            blocks=blocks or keeper["blocks"],
                            updated_at=max(str(row["updated_at"]) for row in merged_rows),
                        )
                    )
                    obsolete_ids = [str(row["id"]) for row in merged_rows[1:]]
                    if obsolete_ids:
                        connection.execute(progress.delete().where(progress.c.id.in_(obsolete_ids)))

            plaza_items = Base.metadata.tables.get("plaza_items")
            if plaza_items is not None and plaza_items.name in available_tables:
                connection.execute(
                    plaza_items.update()
                    .where(plaza_items.c.author_session_id.in_(duplicate_ids))
                    .values(author_session_id=primary_id)
                )
            connection.execute(
                sessions_table.update()
                .where(sessions_table.c.id.in_(duplicate_ids))
                .values(user_id=None)
            )
        if any(len(ids) > 1 for ids in groups.values()):
            logger.info("已合并 sessions 中同一账号的历史重复工作空间")


def ensure_session_columns(engine: Engine) -> None:
    """幂等补齐 ``sessions`` 的 ``user_id`` 列与索引（老库升级用）。"""

    inspector = inspect(engine)
    if "sessions" not in inspector.get_table_names():
        return
    existing = {column["name"] for column in inspector.get_columns("sessions")}
    for name, ddl in SESSION_ADDED_COLUMNS.items():
        if name in existing:
            continue
        with engine.begin() as connection:
            connection.execute(text(f"ALTER TABLE sessions ADD COLUMN {name} {ddl}"))
        logger.info("sessions 已补充列：%s", name)
    _merge_duplicate_workspace_sessions(engine)
    inspector = inspect(engine)
    indexes = list(inspector.get_indexes("sessions"))
    has_unique_user_id = any(
        idx.get("unique") and list(idx.get("column_names") or []) == ["user_id"]
        for idx in indexes
    )
    legacy_index = next((idx for idx in indexes if idx.get("name") == "ix_sessions_user_id"), None)
    if legacy_index is not None and not legacy_index.get("unique"):
        with engine.begin() as connection:
            if engine.dialect.name == "mysql":
                connection.execute(text("DROP INDEX ix_sessions_user_id ON sessions"))
            else:
                connection.execute(text("DROP INDEX ix_sessions_user_id"))
    if not has_unique_user_id:
        with engine.begin() as connection:
            connection.execute(text("CREATE UNIQUE INDEX uq_sessions_user_id ON sessions (user_id)"))


def ensure_profile_columns(engine: Engine) -> None:
    """幂等补齐 ``user_profiles`` 的新增列（老库升级用）。"""

    inspector = inspect(engine)
    if "user_profiles" not in inspector.get_table_names():
        return
    existing = {column["name"] for column in inspector.get_columns("user_profiles")}
    for name, ddl in PROFILE_ADDED_COLUMNS.items():
        if name in existing:
            continue
        with engine.begin() as connection:
            connection.execute(
                text(f"ALTER TABLE user_profiles ADD COLUMN {name} {ddl}")
            )
        logger.info("user_profiles 已补充列：%s", name)


def ensure_material_page_count(engine: Engine) -> None:
    inspector = inspect(engine)
    if "edited_page_count" in {column["name"] for column in inspector.get_columns("materials")}:
        return

    from ..documents.store import read_document

    with engine.begin() as connection:
        connection.execute(text("ALTER TABLE materials ADD COLUMN edited_page_count INTEGER"))
        material_ids = connection.execute(text("SELECT id FROM materials")).scalars().all()
        for material_id in material_ids:
            try:
                document = read_document(material_id)
            except (ValueError, OSError):
                logger.warning("无法回填课件页数：%s", material_id)
                continue
            if document and isinstance(document.get("pages"), list):
                connection.execute(
                    text("UPDATE materials SET edited_page_count=:count WHERE id=:id"),
                    {"count": len(document["pages"]), "id": material_id},
                )


def ensure_ppt_ai_columns(engine: Engine) -> None:
    """幂等补齐 ``ppt_ai_branches`` 的分支用途列，并回填无歧义的历史基准。"""

    inspector = inspect(engine)
    if "ppt_ai_branches" not in inspector.get_table_names():
        return
    existing = {column["name"] for column in inspector.get_columns("ppt_ai_branches")}
    for name, ddl in PPT_AI_ADDED_COLUMNS.items():
        if name in existing:
            continue
        with engine.begin() as connection:
            connection.execute(text(f"ALTER TABLE ppt_ai_branches ADD COLUMN {name} {ddl}"))
        logger.info("ppt_ai_branches 已补充列：%s", name)

    if "kind" not in existing and "kind" not in PPT_AI_ADDED_COLUMNS:
        return
    with engine.begin() as connection:
        bundle_ids = [
            row[0]
            for row in connection.execute(
                text("SELECT DISTINCT bundle_id FROM ppt_ai_branches")
            )
        ]
        for bundle_id in bundle_ids:
            has_baseline = connection.execute(
                text(
                    "SELECT COUNT(*) FROM ppt_ai_branches "
                    "WHERE bundle_id=:bundle AND kind='baseline'"
                ),
                {"bundle": bundle_id},
            ).scalar_one()
            if has_baseline:
                continue
            roots = [
                row[0]
                for row in connection.execute(
                    text(
                        "SELECT id FROM ppt_ai_branches WHERE bundle_id=:bundle "
                        "AND parent_branch_id IS NULL AND status='active' "
                        "ORDER BY created_at ASC"
                    ),
                    {"bundle": bundle_id},
                )
            ]
            if len(roots) == 1:
                connection.execute(
                    text("UPDATE ppt_ai_branches SET kind='baseline' WHERE id=:id"),
                    {"id": roots[0]},
                )
                logger.info("ppt_ai_branches 回填基准分支：%s", roots[0])
            elif len(roots) > 1:
                logger.warning(
                    "ppt_ai_branches bundle=%s 存在 %d 个无父活动分支，未自动选择基准",
                    bundle_id,
                    len(roots),
                )


def init_db(bind: Engine | None = None) -> list[str]:
    """建表并返回实际存在的表名（按契约顺序）；可重复调用。"""

    engine = bind or get_engine()
    Base.metadata.create_all(engine)
    ensure_session_columns(engine)
    ensure_material_page_count(engine)
    ensure_profile_columns(engine)
    ensure_ppt_ai_columns(engine)
    existing = sorted(Base.metadata.tables)
    missing = [name for name in REQUIRED_TABLE_NAMES if name not in existing]
    if missing:
        # 契约表缺失属于装配错误，必须显式暴露而不是静默通过。
        raise RuntimeError(f"建表不完整，缺少：{missing}")
    logger.info("init_db 完成，共 %d 张表：%s", len(existing), ", ".join(existing))
    return list(existing)


if __name__ == "__main__":  # pragma: no cover - 手工建表入口
    from ..settings import configure_logging, get_settings

    configure_logging(get_settings())
    print("tables:", ", ".join(init_db()))
