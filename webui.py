import base64
import asyncio
from io import BytesIO
from typing import Any, Literal
from pathlib import Path
from dataclasses import replace

import qrcode
from fastapi import Query, HTTPException
from qrcode.image.pil import PilImage

from gsuid_core.logger import logger
from gsuid_core.webconsole.plugin_page import PluginAPI, register_plugin_page

from . import command_panel_api
from .config import QQBotUIDConfig, display_mode
from .qq_api import fetch_bot_profile
from .qr_bind import poll_bind_task, create_bind_task
from .startup import qqbotuid_runtime
from .bots_store import (
    BotRow,
    load_rows,
    save_rows,
    delete_row,
    save_bot_profile,
    upsert_bound_bot,
    upsert_manual_bot,
)
from .error_store import ErrorBot, ErrorResponse, QQBotUIDAPIError
from .custom_config import decoration_payload, save_custom_config, delete_custom_config
from .push_service import (
    PushError,
    RECENT_DAYS,
    push_manager,
    send_push_test,
    list_push_groups,
    list_recent_targets,
    get_push_settings,
    save_push_settings,
    get_push_extra,
    save_push_extra,
    save_push_image,
    get_push_image_data_url,
)

WEB_DIR = Path(__file__).with_name("web")

# 群聊 / 频道添加扫码
GROUP_SHARE_URL = "https://qun.qq.com/qunpro/robot/qunshare?robot_uin={uin}"
CHANNEL_SHARE_URL = "https://qun.qq.com/qunpro/robot/share?robot_appid={appid}"

register_plugin_page(
    title="Bot 管理",
    static_dir=WEB_DIR,
    page_id="console",
    description="管理 QQ 官方机器人的启用状态与运行模式，扫码添加机器人后自动写入 AppID / Secret。",
    confirm_message="即将打开 QQBotUID 提供的 Bot 管理页面。确认后侧边栏会收起，页面以嵌入方式打开。",
    title_i18n={"zh-CN": "Bot 管理", "en-US": "Bot Manager", "ja-JP": "Bot 管理"},
    description_i18n={
        "zh-CN": "管理 QQ 官方机器人的启用状态与运行模式，扫码添加机器人后自动写入 AppID / Secret。",
        "en-US": "Manage QQ official bots: enable state and transport mode, with QR binding for AppID / Secret.",
        "ja-JP": "QQ 公式 Bot の有効状態・接続方式を管理し、QR 連携で AppID / Secret を書き込みます。",
    },
    confirm_message_i18n={
        "zh-CN": "即将打开 QQBotUID 提供的 Bot 管理页面。确认后侧边栏会收起，页面以嵌入方式打开。",
        "en-US": "Open the QQBotUID bot manager. The sidebar will collapse and the page will be embedded.",
        "ja-JP": "QQBotUID の Bot 管理を開きます。サイドバーは折りたたまれ埋め込み表示されます。",
    },
    icon="bot",
)

api = PluginAPI()
command_panel_api.register_routes(api)


def _rows_payload() -> list[dict[str, Any]]:
    out = []
    for row in load_rows():
        out.append(
            {
                "enabled": row.enabled,
                "bot_name": row.bot_name,
                "appid": row.appid,
                "secret_set": bool(row.secret),
                "mode": row.mode,
                "uin": row.uin,
                "avatar": row.avatar_url,
            }
        )
    return out


def _replace_rows(raw_rows: list[dict[str, Any]]) -> None:
    """保存列表"""
    old = {row.appid: row for row in load_rows()}
    rows: list[BotRow] = []
    for raw in raw_rows:
        appid = str(raw.get("appid") or "").strip()
        if not appid:
            continue
        mode = display_mode(raw.get("mode"))
        enabled = bool(raw.get("enabled", True))
        prev = old.get(appid)
        if prev is None:
            rows.append(BotRow(appid=appid, enabled=enabled, mode=mode))
        else:
            rows.append(replace(prev, enabled=enabled, mode=mode))
    save_rows(rows)


def _qr_data_url(url: str) -> str:
    img = qrcode.make(url, image_factory=PilImage)
    buf = BytesIO()
    img.save(buf, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


async def _refresh_profile(appid: str, secret: str) -> bool:
    """扫码绑定成功时取一次机器人自身资料"""
    config = QQBotUIDConfig.from_config()
    config.appid = appid
    config.secret = secret
    profile = await fetch_bot_profile(config)
    if profile is None:
        return False
    return save_bot_profile(
        appid,
        uin=profile.uin,
        bot_name=profile.bot_name,
        avatar=profile.avatar,
        bot_id=profile.bot_id,
        union_openid=profile.union_openid,
        description=profile.description,
    )


@api.get("/errors")
async def qqbotuid_errors(
    days: int = Query(1, ge=1, le=30),
    appid: str = Query("", max_length=128),
    page: int = Query(1, ge=1, le=100000),
    page_size: int = Query(20, ge=1, le=100),
    view: Literal["recent", "types"] = "recent",
) -> ErrorResponse:
    if days not in {1, 7, 30}:
        raise HTTPException(status_code=422, detail="时间范围须为今日、7 天或 30 天")
    data = await QQBotUIDAPIError.query_errors(days, appid, page, page_size, view)
    bots = {bot.appid: bot for bot in data.bots}
    for row in await asyncio.to_thread(load_rows):
        bots[row.appid] = ErrorBot(appid=row.appid, bot_name=row.bot_name, avatar=row.avatar_url)
    data.bots = sorted(bots.values(), key=lambda bot: (bot.bot_name, bot.appid))
    return {"status": 0, "msg": "ok", "data": data}


@api.get("/bots")
async def qqbotuid_bots():
    return {"status": 0, "msg": "ok", "data": {"bots": _rows_payload()}}


@api.get("/push/groups")
async def qqbotuid_push_groups(appid: str = Query("", max_length=128)):
    try:
        groups = await list_push_groups(appid)
    except PushError as e:
        return {"status": 1, "msg": str(e), "data": None}
    return {"status": 0, "msg": "ok", "data": {"groups": groups}}


@api.get("/push/recent")
async def qqbotuid_push_recent(
    appid: str = Query("", max_length=128),
    target_type: str = Query("direct", max_length=16),
    days: int = Query(RECENT_DAYS, ge=1, le=366),
):
    try:
        result = await list_recent_targets(appid, target_type, days)
    except PushError as e:
        return {"status": 1, "msg": str(e), "data": None}
    return {"status": 0, "msg": "ok", "data": result}


@api.get("/push/settings")
async def qqbotuid_push_settings(appid: str = Query("", max_length=128)):
    try:
        settings = await asyncio.to_thread(get_push_settings, appid)
    except PushError as e:
        return {"status": 1, "msg": str(e), "data": None}
    return {"status": 0, "msg": "ok", "data": settings}


@api.post("/push/settings")
async def qqbotuid_push_save_settings(data: dict[str, Any]):
    try:
        settings = await asyncio.to_thread(
            save_push_settings,
            str(data.get("appid") or ""),
            data.get("test_users"),
            data.get("test_groups"),
        )
    except PushError as e:
        return {"status": 1, "msg": str(e), "data": None}
    return {"status": 0, "msg": "ok", "data": settings}


@api.get("/push/extra")
async def qqbotuid_push_extra(appid: str = Query("", max_length=128)):
    try:
        extra = await asyncio.to_thread(get_push_extra, appid)
    except PushError as e:
        return {"status": 1, "msg": str(e), "data": None}
    return {"status": 0, "msg": "ok", "data": extra}


@api.post("/push/extra")
async def qqbotuid_push_save_extra(data: dict[str, Any]):
    try:
        extra = await asyncio.to_thread(
            save_push_extra,
            str(data.get("appid") or ""),
            data.get("buttons"),
            data.get("suggest_prompts"),
            data.get("content"),
        )
    except PushError as e:
        return {"status": 1, "msg": str(e), "data": None}
    return {"status": 0, "msg": "ok", "data": extra}


@api.post("/push/image")
async def qqbotuid_push_image_upload(data: dict[str, Any]):
    try:
        result = await asyncio.to_thread(save_push_image, data.get("data"))
    except PushError as e:
        return {"status": 1, "msg": str(e), "data": None}
    return {"status": 0, "msg": "ok", "data": result}


@api.get("/push/image")
async def qqbotuid_push_image_preview(name: str = Query("", max_length=64)):
    try:
        result = await asyncio.to_thread(get_push_image_data_url, name)
    except PushError as e:
        return {"status": 1, "msg": str(e), "data": None}
    return {"status": 0, "msg": "ok", "data": result}


@api.post("/push/test")
async def qqbotuid_push_test(data: dict[str, Any]):
    try:
        result = await send_push_test(
            str(data.get("appid") or ""),
            data.get("target_type"),
            data.get("target_ids"),
            str(data.get("content") or ""),
        )
    except PushError as e:
        return {"status": 1, "msg": str(e), "data": None}
    return {"status": 0, "msg": "ok", "data": result}


@api.post("/push/start")
async def qqbotuid_push_start(data: dict[str, Any]):
    targets = data.get("targets")
    if not isinstance(targets, list):
        targets = []
    try:
        job = await push_manager.start(
            str(data.get("appid") or ""),
            data.get("target_type"),
            [str(item) for item in targets],
            str(data.get("content") or ""),
        )
    except PushError as e:
        return {"status": 1, "msg": str(e), "data": None}
    return {"status": 0, "msg": "ok", "data": job}


@api.get("/push/job")
async def qqbotuid_push_current_job(
    appid: str = Query("", max_length=128),
    target_type: str = Query("direct", max_length=16),
):
    return {"status": 0, "msg": "ok", "data": {"job": push_manager.current(appid, target_type)}}


@api.get("/push/job/{job_id}")
async def qqbotuid_push_job(job_id: str):
    job = push_manager.get(job_id)
    if job is None:
        return {"status": 1, "msg": "推送任务不存在或已过期", "data": None}
    return {"status": 0, "msg": "ok", "data": job}


@api.post("/push/job/{job_id}/stop")
async def qqbotuid_push_job_stop(job_id: str):
    try:
        job = push_manager.stop(job_id)
    except PushError as e:
        return {"status": 1, "msg": str(e), "data": None}
    return {"status": 0, "msg": "ok", "data": job}


@api.post("/push/job/{job_id}/dismiss")
async def qqbotuid_push_job_dismiss(job_id: str):
    try:
        job = push_manager.dismiss(job_id)
    except PushError as e:
        return {"status": 1, "msg": str(e), "data": None}
    return {"status": 0, "msg": "ok", "data": job}


@api.get("/decoration")
async def qqbotuid_get_decoration(appid: str = Query("", max_length=128)):
    """消息追加配置：按 AppID 区分；本地保存，不进早柚插件配置也不提交 QQ。"""
    return {"status": 0, "msg": "ok", "data": decoration_payload(appid.strip())}


@api.post("/decoration")
async def qqbotuid_save_decoration(
    data: dict[str, Any], appid: str = Query("", max_length=128)
):
    target = appid.strip() or str(data.get("appid") or "").strip()
    payload = data.get("config") if isinstance(data.get("config"), dict) else data
    ok, error = await asyncio.to_thread(save_custom_config, payload, target)
    if not ok:
        return {"status": 1, "msg": error, "data": None}
    return {"status": 0, "msg": "ok", "data": decoration_payload(target)}


@api.delete("/decoration/{appid}")
async def qqbotuid_delete_decoration(appid: str):
    """删除某个机器人的单独配置，让它重新继承全局默认。"""
    removed = await asyncio.to_thread(delete_custom_config, appid.strip())
    if not removed:
        return {"status": 1, "msg": "没有找到该机器人的单独配置", "data": None}
    return {"status": 0, "msg": "ok", "data": decoration_payload("")}


def _find_row(appid: str) -> BotRow | None:
    return next((row for row in load_rows() if row.appid == appid), None)


@api.get("/bots/{appid}")
async def qqbotuid_bot_detail(appid: str):
    """机器人详情：身份信息 + 群聊 / 频道添加二维码。"""
    row = _find_row(appid)
    if row is None:
        return {"status": 1, "msg": "机器人不存在", "data": None}
    if row.secret and not (row.uin and row.bot_id and row.union_openid):
        await _refresh_profile(row.appid, row.secret)
        row = _find_row(appid) or row
    group_url = GROUP_SHARE_URL.format(uin=row.uin) if row.uin else ""
    channel_url = CHANNEL_SHARE_URL.format(appid=row.appid)
    return {
        "status": 0,
        "msg": "ok",
        "data": {
            "appid": row.appid,
            "uin": row.uin,
            "bot_id": row.bot_id,
            "union_openid": row.union_openid,
            "bot_name": row.bot_name,
            "description": row.description,
            "avatar": row.avatar_url,
            "qrcodes": [
                {
                    "key": "group",
                    "label": "群聊添加",
                    "url": group_url,
                    "qr": _qr_data_url(group_url) if group_url else "",
                },
                {
                    "key": "channel",
                    "label": "频道添加",
                    "url": channel_url,
                    "qr": _qr_data_url(channel_url),
                },
            ],
        },
    }


@api.post("/bots")
async def qqbotuid_save_bots(data: dict[str, Any]):
    _replace_rows([r for r in data.get("bots", []) if isinstance(r, dict)])
    reloaded = await _reload_runtime()
    return {"status": 0, "msg": "ok", "data": {"bots": _rows_payload(), "reloaded": reloaded}}


@api.post("/bots/manual")
async def qqbotuid_add_manual_bot(data: dict[str, Any]):
    """手动填写 AppID / Secret 添加机器人。"""
    appid = str(data.get("appid") or "").strip()
    secret = str(data.get("secret") or "").strip()
    bot_name = str(data.get("bot_name") or "").strip()
    if not appid:
        return {"status": 1, "msg": "请填写 AppID", "data": None}
    if not secret:
        return {"status": 1, "msg": "请填写密钥 Secret", "data": None}

    mode = display_mode(data.get("mode"))
    enabled = data.get("enabled", True) is not False
    created = await asyncio.to_thread(
        upsert_manual_bot, appid, secret, "", bot_name, mode, enabled
    )

    profile_ok = False
    try:
        config = QQBotUIDConfig.from_config()
        config.appid = appid
        config.secret = secret
        profile = await asyncio.wait_for(fetch_bot_profile(config), timeout=10)
        if profile is not None:
            await asyncio.to_thread(
                save_bot_profile,
                appid,
                uin=profile.uin,
                bot_name="" if bot_name else profile.bot_name,
                avatar=profile.avatar,
                bot_id=profile.bot_id,
                union_openid=profile.union_openid,
                description=profile.description,
            )
            profile_ok = True
    except Exception as e:
        logger.warning(f"[QQBotUID] 手动添加后获取机器人资料失败: {e}")

    row = _find_row(appid)
    uin = row.uin if row else ""
    reloaded = await _reload_runtime()
    return {
        "status": 0,
        "msg": "ok",
        "data": {
            "appid": appid,
            "uin": uin,
            "uin_ok": bool(uin),
            "created": created,
            "profile_ok": profile_ok,
            "reloaded": reloaded,
            "bots": _rows_payload(),
        },
    }


@api.delete("/bots/{appid}")
async def qqbotuid_delete_bot(appid: str):
    """删掉一个机器人"""
    if not delete_row(appid):
        return {"status": 1, "msg": "机器人不存在", "data": None}
    reloaded = await _reload_runtime()
    return {"status": 0, "msg": "ok", "data": {"bots": _rows_payload(), "reloaded": reloaded}}


@api.post("/bind/create")
async def qqbotuid_bind_create():
    task_id, url = await create_bind_task()
    return {"status": 0, "msg": "ok", "data": {"task_id": task_id, "url": url, "qr_data_url": _qr_data_url(url)}}


async def _reload_runtime() -> bool:
    await command_panel_api.prune_panel_clients()
    try:
        await qqbotuid_runtime.restart()
    except Exception as e:
        logger.warning(f"[QQBotUID] 扫码绑定后重载运行时失败，需手动重启核心: {e}")
        return False
    return True


@api.post("/bind/poll")
async def qqbotuid_bind_poll(data: dict[str, Any]):
    result = await poll_bind_task(str(data.get("task_id") or ""))
    if result.get("status") != "completed":
        return {"status": 0, "msg": "ok", "data": result}
    created = upsert_bound_bot(str(result["appid"]), str(result["secret"]))
    await _refresh_profile(str(result["appid"]), str(result["secret"]))
    reloaded = await _reload_runtime()
    payload = {
        "status": "completed",
        "appid": result["appid"],
        "created": created,
        "reloaded": reloaded,
        "bots": _rows_payload(),
    }
    return {"status": 0, "msg": "ok", "data": payload}
