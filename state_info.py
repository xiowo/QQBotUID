import json
import time
from typing import Any, List, Dict, ClassVar, Optional
from datetime import datetime

from sqlmodel import Field, col
from sqlalchemy import Text, Table, UniqueConstraint, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from gsuid_core.logger import logger
from gsuid_core.webconsole.mount_app import PageSchema, GsAdminModel, site
from gsuid_core.utils.database.base_models import BaseBotIDModel, with_session, with_read_session

RECV_SETTINGS = {"all", "only_mention", "mention_and_context"}


async def ensure_table() -> None:
    import gsuid_core.utils.database.base_models as bm

    await bm.init_database()
    async with bm.engine.begin() as conn:
        await conn.run_sync(QQBotUIDGroupState.__table__.create, checkfirst=True)


class QQBotUIDGroupState(BaseBotIDModel, table=True):
    """机器人在群里的状态（对应 /v2/groups/{group_openid}/bot_state）"""

    __tablename__: ClassVar[str] = "QQBotUID_Group_State"
    __table__: ClassVar[Table]
    __table_args__ = (
        UniqueConstraint("bot_id", "group_openid", name="record_qqbotuid_group_state"),
        {"extend_existing": True},
    )

    group_openid: str = Field(title="群 OpenID")
    joined_at: str = Field(default="", title="入群时间（RFC3339）")
    allow_proactive_msg: bool = Field(default=False, title="是否接收主动推送")
    recv_msg_setting: str = Field(default="", title="接收消息设置：all / only_mention / mention_and_context")
    member_role: str = Field(default="", title="群内角色：member / owner / admin")
    admin_permissions: str = Field(default="", sa_type=Text, title="管理员权限项及群主授权状态（JSON）")
    updated_at: float = Field(default=0.0, title="更新时间")

    @classmethod
    @with_session
    async def upsert(cls, session: AsyncSession, bot_id: str, group_openid: str, values: Dict[str, Any]) -> None:
        row = await cls._fetch(session, bot_id, group_openid)
        if row is None:
            session.add(cls(bot_id=bot_id, group_openid=group_openid, updated_at=time.time(), **values))
            return
        for key, value in values.items():
            setattr(row, key, value)
        row.updated_at = time.time()
        session.add(row)

    @classmethod
    async def _fetch(
        cls,
        session: AsyncSession,
        bot_id: str,
        group_openid: str,
    ) -> Optional["QQBotUIDGroupState"]:
        stmt = select(cls).where(col(cls.bot_id) == bot_id, col(cls.group_openid) == group_openid)
        return (await session.execute(stmt)).scalars().first()

    @classmethod
    @with_read_session
    async def select_state(
        cls,
        session: AsyncSession,
        bot_id: str,
        group_openid: str,
    ) -> Optional["QQBotUIDGroupState"]:
        return await cls._fetch(session, bot_id, group_openid)

    @classmethod
    @with_read_session
    async def list_proactive(
        cls,
        session: AsyncSession,
        bot_id: str,
    ) -> List["QQBotUIDGroupState"]:
        """开启了主动消息权限的群。"""
        stmt = (
            select(cls)
            .where(col(cls.bot_id) == bot_id, col(cls.allow_proactive_msg) == True)  # noqa: E712
            .order_by(col(cls.updated_at).desc())
        )
        return list((await session.execute(stmt)).scalars().all())


async def _upsert(bot_id: str, group_openid: str, values: Dict[str, Any]) -> None:
    bot_id = str(bot_id or "").strip()
    group_openid = str(group_openid or "").strip()
    if not bot_id or not group_openid or not values:
        return
    error: Optional[Exception] = None
    for _ in range(2):
        try:
            await QQBotUIDGroupState.upsert(bot_id, group_openid, values)
            return
        except IntegrityError as e:
            # 同一群并发插行，再走一次更新
            error = e
            continue
        except Exception as e:
            logger.warning(f"[QQBotUID] 群状态落库失败（{group_openid}）: {e}")
            return
    logger.warning(f"[QQBotUID] 群状态落库失败（{group_openid}）: {error}")


async def record_proactive_permission(bot_id: str, group_openid: str, allow: bool) -> None:
    """记录群主动消息权限（GROUP_BOT_PROACTIVE_MSG_CHANGE 事件），只改这一个字段。"""
    await _upsert(bot_id, group_openid, {"allow_proactive_msg": bool(allow)})


async def record_recv_setting(bot_id: str, group_openid: str, setting: str) -> None:
    """记录群内接收消息范围（GROUP_BOT_RECV_SCOPE_CHANGE 事件）。"""
    setting = str(setting or "").strip()
    if setting not in RECV_SETTINGS:
        return
    await _upsert(bot_id, group_openid, {"recv_msg_setting": setting})


async def record_member_role(
    bot_id: str,
    group_openid: str,
    role: str,
    admin_permissions: Any = None,
) -> None:
    """记录机器人群内角色（GROUP_MEMBER_ROLE_CHANGE 事件）。"""
    role = str(role or "").strip()
    if not role:
        return
    values: Dict[str, Any] = {"member_role": role}
    if isinstance(admin_permissions, list) and admin_permissions:
        values["admin_permissions"] = json.dumps(admin_permissions, ensure_ascii=False)
    elif role != "admin":
        # 被取消管理员：旧权限快照作废
        values["admin_permissions"] = ""
    await _upsert(bot_id, group_openid, values)


async def record_bot_joined(bot_id: str, group_openid: str, timestamp: Any) -> None:
    """记录机器人入群时间（GROUP_ADD_ROBOT 事件）。"""
    try:
        joined_at = datetime.fromtimestamp(int(timestamp)).astimezone().isoformat(timespec="seconds")
    except (TypeError, ValueError, OSError):
        return
    await _upsert(bot_id, group_openid, {"joined_at": joined_at})


async def get_group_state(bot_id: str, group_openid: str) -> Optional["QQBotUIDGroupState"]:
    """群内状态；没记录过返回 None。"""
    return await QQBotUIDGroupState.select_state(bot_id, group_openid)


async def get_proactive_permission(bot_id: str, group_openid: str) -> Optional[bool]:
    """群主动消息权限；没记录过返回 None。"""
    row = await get_group_state(bot_id, group_openid)
    return row.allow_proactive_msg if row is not None else None


async def list_proactive_groups(bot_id: str) -> List["QQBotUIDGroupState"]:
    """群状态里开启了主动消息的群。"""
    return await QQBotUIDGroupState.list_proactive(bot_id)


@site.register_admin
class QQBotUIDGroupStateAdmin(GsAdminModel):
    pk_name = "id"
    page_schema = PageSchema(
        label="QQBotUID 群状态",
        icon="fa fa-bullhorn",
    )  # type: ignore
    model = QQBotUIDGroupState
