from sqlmodel import col
from sqlalchemy import delete
from sqlalchemy.ext.asyncio import AsyncSession

from gsuid_core.logger import logger
from gsuid_core.utils.database.base_models import BaseBotIDModel, with_session


class _GroupCleaner(BaseBotIDModel):
    @classmethod
    @with_session
    async def delete_rows(cls, session: AsyncSession, bot_id: str, group_openid: str) -> None:
        from .user_info import QQBotUIDUser
        from .group_info import QQBotUIDGroupInfo
        from .state_info import QQBotUIDGroupState

        for model in (QQBotUIDGroupState, QQBotUIDGroupInfo, QQBotUIDUser):
            await session.execute(
                delete(model).where(col(model.bot_id) == bot_id, col(model.group_openid) == group_openid)
            )


async def delete_group_records(bot_id: str, group_openid: str) -> None:
    """机器人退群 / 群解散：清掉这个群的群状态、群信息、群成员。"""
    bot_id = str(bot_id or "").strip()
    group_openid = str(group_openid or "").strip()
    if not bot_id or not group_openid:
        return
    try:
        await _GroupCleaner.delete_rows(bot_id, group_openid)
    except Exception as e:
        logger.warning(f"[QQBotUID] 群记录删除失败（{group_openid}）: {e}")
