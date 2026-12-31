import json
import re
import time
import uuid
import base64
import hashlib
import asyncio
import contextlib
from io import BytesIO
from typing import Any, Set, List, Dict, Tuple, Optional
from dataclasses import field, dataclass
from datetime import date, timedelta
from functools import partial

from PIL import Image
from sqlmodel import col, select
from sqlalchemy import func
from sqlalchemy.ext.asyncio import AsyncSession

from gsuid_core.logger import logger
from gsuid_core.models import Message, MessageSend
from gsuid_core.global_val import bot_val
from gsuid_core.data_store import get_res_path
from gsuid_core.utils.database.base_models import with_read_session
from gsuid_core.utils.database.global_val_models import CoreDataAnalysis, DataType

from .config import PLATFORM_BOT_ID, QQBotUIDConfig, proactive_interval_ms
from .convert import send_endpoint
from .qq_api import image_meta
from .bots_store import BotRow, load_rows
from .group_info import get_group_info_map
from .state_info import list_proactive_groups, get_proactive_permission
from .custom_config import normalize_payload

MAX_ERRORS = 20
MAX_TEST_TARGETS = 50
RECENT_DAYS = 7
TARGET_TYPES = {"direct", "group"}
PUSH_CONFIG_PATH = get_res_path("QQBotUID") / "push_config.json"
PUSH_IMAGE_DIR = get_res_path("QQBotUID") / "push_images"
PUSH_IMAGE_MAX_BYTES = 10 * 1024 * 1024
PUSH_IMAGE_FORMATS = {"PNG": ".png", "JPEG": ".jpg", "GIF": ".gif", "WEBP": ".webp"}
PUSH_IMAGE_MIMES = {".png": "image/png", ".jpg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp"}
PUSH_IMAGE_NAME_PATTERN = re.compile(r"^[0-9a-f]{16}\.(?:png|jpg|gif|webp)$")
PUSH_IMAGE_REF_PATTERN = re.compile(r"push_images[/\\]([0-9a-f]{16}\.(?:png|jpg|gif|webp))")


class PushError(ValueError):
    """批量推送的参数或状态错误。"""


def _find_bot(appid: str) -> Optional[BotRow]:
    appid = str(appid or "").strip()
    if not appid:
        return None
    return next((row for row in load_rows() if row.appid == appid), None)


def _require_bot(appid: str) -> BotRow:
    row = _find_bot(appid)
    if row is None:
        raise PushError("机器人不存在，请刷新 Bot 列表")
    if not row.secret:
        raise PushError("机器人未设置 Secret，请先扫码绑定")
    return row


def _target_type(value: Any) -> str:
    target_type = str(value or "").strip().lower()
    if target_type not in TARGET_TYPES:
        raise PushError("推送类型只能是私聊或群聊")
    return target_type


OPENID_PATTERN = re.compile(r"^[0-9A-Fa-f]{32}$")


def _is_valid_openid(value: str) -> bool:
    return bool(OPENID_PATTERN.fullmatch(value))


def _adapter_for(row: BotRow):
    from .runner import QQBotUID

    config = QQBotUIDConfig.from_config()
    config.appid = row.appid
    config.secret = row.secret
    return QQBotUID(config, None)


async def _send_with(
    adapter: Any,
    target_type: str,
    target_id: str,
    content: str,
    extra: Optional[Dict[str, Any]] = None,
) -> Tuple[bool, str, str]:
    segments = [Message(type="text", data=content)]
    buttons = (extra or {}).get("buttons") or []
    if buttons:
        segments.append(Message(type="buttons", data=buttons))
    if target_type == "direct":
        prompts = [str(item).strip() for item in ((extra or {}).get("suggest_prompts") or []) if str(item).strip()][:3]
        if prompts:
            segments.append(Message(type="suggest_prompt", data=prompts))
    send = MessageSend(
        bot_id=adapter.config.platform_bot_id,
        bot_self_id=adapter.config.self_id,
        target_type=target_type,
        target_id=target_id,
        msg_id="",
        content=segments,
    )
    endpoint = send_endpoint(send)
    if endpoint is None:
        return False, "", "缺少有效的发送目标"
    message_id, error = await adapter.post_message_detail(send, endpoint, "", decorate=False)
    if message_id:
        return True, message_id, ""
    return False, "", error or "发送失败"


def _load_push_store() -> Dict[str, Any]:
    if not PUSH_CONFIG_PATH.exists():
        return {"bots": {}}
    try:
        raw = json.loads(PUSH_CONFIG_PATH.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as e:
        logger.warning(f"[QQBotUID] 推送设置解析失败，使用默认设置: {e}")
        return {"bots": {}}
    bots = raw.get("bots") if isinstance(raw, dict) else None
    return {"bots": bots if isinstance(bots, dict) else {}}


def _save_push_store(store: Dict[str, Any]) -> None:
    PUSH_CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp = PUSH_CONFIG_PATH.parent / f"{PUSH_CONFIG_PATH.name}.tmp"
    tmp.write_text(json.dumps(store, indent=4, ensure_ascii=False), encoding="utf-8")
    tmp.replace(PUSH_CONFIG_PATH)


def _normalize_extra(buttons: Any, prompts: Any) -> Tuple[List[List[Dict[str, Any]]], List[str]]:
    config, error = normalize_payload(
        {
            "buttons": buttons if isinstance(buttons, list) else [],
            "suggest_prompts": prompts if isinstance(prompts, list) else [],
        }
    )
    if config is None:
        raise PushError(error)
    return config.buttons, config.suggest_prompts


def _entry_has_push_data(entry: Dict[str, Any]) -> bool:
    return bool(
        entry.get("test_users")
        or entry.get("test_groups")
        or entry.get("buttons")
        or entry.get("suggest_prompts")
        or entry.get("content")
    )


def _read_targets(raw: Dict[str, Any], key: str) -> List[str]:
    value = raw.get(key)
    if not isinstance(value, list):
        return []
    result: List[str] = []
    for item in value:
        target = str(item or "").strip()
        if target and target not in result:
            result.append(target)
    return result


def _normalize_targets(value: Any, label: str) -> List[str]:
    """校验并去重测试目标列表，空项忽略。"""
    result: List[str] = []
    for item in value if isinstance(value, list) else []:
        target = str(item or "").strip()
        if not target:
            continue
        if not _is_valid_openid(target):
            raise PushError(f"{label} OpenID 格式不正确，应为 32 位英文或数字")
        if target not in result:
            result.append(target)
    if len(result) > MAX_TEST_TARGETS:
        raise PushError(f"{label} OpenID 最多保存 {MAX_TEST_TARGETS} 个")
    return result


def load_push_settings(appid: str) -> Dict[str, Any]:
    """读取某个机器人的固定测试目标设置。"""
    appid = str(appid or "").strip()
    if not appid:
        return {"appid": "", "test_users": [], "test_groups": []}
    raw = _load_push_store()["bots"].get(appid)
    raw = raw if isinstance(raw, dict) else {}
    return {
        "appid": appid,
        "test_users": _read_targets(raw, "test_users"),
        "test_groups": _read_targets(raw, "test_groups"),
    }


def get_push_settings(appid: str) -> Dict[str, Any]:
    _require_bot(appid)
    return load_push_settings(appid)


def save_push_settings(appid: str, test_users: Any, test_groups: Any) -> Dict[str, Any]:
    """保存固定测试用户 / 测试群列表。"""
    row = _require_bot(appid)
    users = _normalize_targets(test_users, "测试用户")
    groups = _normalize_targets(test_groups, "测试群")
    store = _load_push_store()
    bots = store["bots"]
    existing = bots.get(row.appid)
    entry = dict(existing) if isinstance(existing, dict) else {}
    if users:
        entry["test_users"] = users
    else:
        entry.pop("test_users", None)
    if groups:
        entry["test_groups"] = groups
    else:
        entry.pop("test_groups", None)
    if _entry_has_push_data(entry):
        bots[row.appid] = entry
    else:
        bots.pop(row.appid, None)
    _save_push_store(store)
    return load_push_settings(row.appid)


def _decode_image_data(data: Any) -> bytes:
    text = str(data or "").strip()
    if not text:
        raise PushError("请选择要上传的图片")
    if text.startswith("data:"):
        header, _, payload = text.partition(",")
        if not header.startswith("data:image/") or ";base64" not in header or not payload:
            raise PushError("图片数据格式不正确")
    else:
        payload = text
    try:
        raw = base64.b64decode("".join(payload.split()), validate=True)
    except ValueError:
        raise PushError("图片数据解析失败")
    if not raw:
        raise PushError("图片内容为空")
    if len(raw) > PUSH_IMAGE_MAX_BYTES:
        raise PushError("图片大小不能超过 10MB")
    return raw


def save_push_image(data: Any) -> Dict[str, Any]:
    """把 WebUI 上传的图片缓存到插件目录，返回可直接写进推送内容的 markdown。"""
    raw = _decode_image_data(data)
    _, suffix = image_meta(raw)
    if not suffix:
        raise PushError("仅支持 PNG / JPG / GIF / WEBP 图片")
    try:
        with Image.open(BytesIO(raw)) as img:
            fmt = str(img.format or "").upper()
            img.load()
            width, height = img.size
    except Exception:
        raise PushError("图片文件已损坏或不是有效图片")
    ext = PUSH_IMAGE_FORMATS.get(fmt)
    if ext is None:
        raise PushError("仅支持 PNG / JPG / GIF / WEBP 图片")
    if ext != f".{suffix}":
        raise PushError("图片内容与格式不符")
    filename = f"{hashlib.sha256(raw).hexdigest()[:16]}{ext}"
    path = PUSH_IMAGE_DIR / filename
    try:
        if not path.is_file():
            PUSH_IMAGE_DIR.mkdir(parents=True, exist_ok=True)
            tmp = PUSH_IMAGE_DIR / f"{filename}.tmp"
            tmp.write_bytes(raw)
            tmp.replace(path)
    except OSError as e:
        raise PushError(f"保存图片失败: {e}")
    cached = path.as_posix()
    return {
        "path": cached,
        "markdown": f"![图片 #{width}px #{height}px]({cached})",
    }


def _cleanup_push_images(store: Dict[str, Any]) -> None:
    """删掉缓存目录里没被任何机器人暂存内容引用的图片。"""
    if not PUSH_IMAGE_DIR.is_dir():
        return
    referenced: Set[str] = set()
    for entry in store["bots"].values():
        if not isinstance(entry, dict):
            continue
        referenced.update(PUSH_IMAGE_REF_PATTERN.findall(str(entry.get("content") or "")))
    try:
        files = list(PUSH_IMAGE_DIR.iterdir())
    except OSError as e:
        logger.warning(f"[QQBotUID] 读取推送图片缓存目录失败: {e}")
        return
    for path in files:
        if not path.is_file() or path.name in referenced:
            continue
        if not PUSH_IMAGE_NAME_PATTERN.fullmatch(path.name):
            continue
        try:
            path.unlink()
        except OSError as e:
            logger.warning(f"[QQBotUID] 删除过期推送图片失败（{path.name}）: {e}")


def get_push_image_data_url(name: Any) -> Dict[str, str]:
    """读取缓存图片的 data URL，供推送预览显示本地图片。"""
    filename = str(name or "").strip()
    if not PUSH_IMAGE_NAME_PATTERN.fullmatch(filename):
        raise PushError("图片不存在")
    path = PUSH_IMAGE_DIR / filename
    if not path.is_file():
        raise PushError("图片不存在")
    try:
        raw = path.read_bytes()
    except OSError as e:
        raise PushError(f"读取图片失败: {e}")
    mime = PUSH_IMAGE_MIMES[path.suffix.lower()]
    return {"data_url": f"data:{mime};base64,{base64.b64encode(raw).decode('ascii')}"}


def load_push_extra(appid: str) -> Dict[str, Any]:
    """读取某个机器人的推送按钮 / 自动建议 / 暂存内容。"""
    appid = str(appid or "").strip()
    if not appid:
        return {"appid": "", "buttons": [], "suggest_prompts": [], "content": ""}
    raw = _load_push_store()["bots"].get(appid)
    raw = raw if isinstance(raw, dict) else {}
    buttons = raw.get("buttons")
    prompts = raw.get("suggest_prompts")
    return {
        "appid": appid,
        "buttons": buttons if isinstance(buttons, list) else [],
        "suggest_prompts": prompts if isinstance(prompts, list) else [],
        "content": str(raw.get("content") or ""),
    }


def get_push_extra(appid: str) -> Dict[str, Any]:
    _require_bot(appid)
    return load_push_extra(appid)


def save_push_extra(
    appid: str,
    buttons: Any,
    suggest_prompts: Any,
    content: Any = None,
) -> Dict[str, Any]:
    """暂存批量推送专用的按钮、自动建议与推送内容。"""
    row = _require_bot(appid)
    clean_buttons, clean_prompts = _normalize_extra(buttons, suggest_prompts)
    store = _load_push_store()
    bots = store["bots"]
    existing = bots.get(row.appid)
    entry = dict(existing) if isinstance(existing, dict) else {}
    if clean_buttons:
        entry["buttons"] = clean_buttons
    else:
        entry.pop("buttons", None)
    if any(clean_prompts):
        entry["suggest_prompts"] = clean_prompts
    else:
        entry.pop("suggest_prompts", None)
    if content is not None:
        text = str(content or "").strip()
        if text:
            entry["content"] = text
        else:
            entry.pop("content", None)
    if _entry_has_push_data(entry):
        bots[row.appid] = entry
    else:
        bots.pop(row.appid, None)
    _save_push_store(store)
    _cleanup_push_images(store)
    return load_push_extra(row.appid)


async def list_push_groups(appid: str) -> List[Dict[str, Any]]:
    """群推送可选目标。"""
    _require_bot(appid)
    states = await list_proactive_groups(PLATFORM_BOT_ID)
    infos = await get_group_info_map(PLATFORM_BOT_ID, [state.group_openid for state in states])
    groups: List[Dict[str, Any]] = []
    for state in states:
        info = infos.get(state.group_openid)
        groups.append(
            {
                "group_openid": state.group_openid,
                "group_name": info.group_name if info is not None else "",
            }
        )
    return groups


class _RecentTargetQuery:
    """数据看板里某台机器人近期有命令使用记录的目标。"""

    @classmethod
    @with_read_session
    async def targets(
        cls,
        session: AsyncSession,
        data_type: DataType,
        bot_id: str,
        bot_self_id: str,
        start_date: date,
        end_date: date,
    ) -> List[Tuple[str, int, str]]:
        stmt = (
            select(
                col(CoreDataAnalysis.target_id),
                func.sum(col(CoreDataAnalysis.command_count)),
                func.max(col(CoreDataAnalysis.date)),
            )
            .where(
                col(CoreDataAnalysis.data_type) == data_type,
                col(CoreDataAnalysis.bot_id) == bot_id,
                col(CoreDataAnalysis.bot_self_id) == bot_self_id,
                col(CoreDataAnalysis.date) >= start_date,
                col(CoreDataAnalysis.date) < end_date,
            )
            .group_by(col(CoreDataAnalysis.target_id))
        )
        rows = (await session.execute(stmt)).all()
        result: List[Tuple[str, int, str]] = []
        for target_id, count, last_date in rows:
            if not target_id:
                continue
            result.append((str(target_id), int(count or 0), str(last_date or "")))
        return result


def _normalize_target_id(target_id: str, target_type: str) -> str:
    value = str(target_id or "").strip()
    if target_type == "direct" and ":" in value:
        value = value.split(":", 1)[1].strip()
    return value


def _recent_usage_from_memory(bot_self_id: str, target_type: str) -> Dict[str, int]:
    platform = bot_val.get(PLATFORM_BOT_ID, {}).get(bot_self_id)
    if not isinstance(platform, dict):
        return {}
    bucket = platform.get("user" if target_type == "direct" else "group")
    if not isinstance(bucket, dict):
        return {}
    usage: Dict[str, int] = {}
    for target_id, commands in bucket.items():
        if not isinstance(commands, dict):
            continue
        count = 0
        for value in commands.values():
            try:
                count += int(value or 0)
            except (TypeError, ValueError):
                continue
        key = _normalize_target_id(str(target_id), target_type)
        if key and count > 0:
            usage[key] = usage.get(key, 0) + count
    return usage


async def list_recent_targets(appid: str, target_type: Any, days: Any = RECENT_DAYS) -> Dict[str, Any]:
    """数据看板近 N 天有命令使用记录的用户 / 群。"""
    row = _require_bot(appid)
    kind = _target_type(target_type)
    try:
        window = int(days or RECENT_DAYS)
    except (TypeError, ValueError):
        window = RECENT_DAYS
    window = max(1, min(window, 366))
    today = date.today()
    start = today - timedelta(days=window - 1)
    data_type = DataType.USER if kind == "direct" else DataType.GROUP

    usage: Dict[str, Dict[str, Any]] = {}
    try:
        rows = await _RecentTargetQuery.targets(data_type, PLATFORM_BOT_ID, row.self_id, start, today)
    except Exception as e:
        logger.warning(f"[QQBotUID] 读取数据看板命令统计失败: {e}")
        rows = []
    for target_id, count, last_date in rows:
        key = _normalize_target_id(target_id, kind)
        if not key:
            continue
        entry = usage.setdefault(key, {"count": 0, "last_date": ""})
        entry["count"] += count
        if last_date > entry["last_date"]:
            entry["last_date"] = last_date

    for key, count in _recent_usage_from_memory(row.self_id, kind).items():
        entry = usage.setdefault(key, {"count": 0, "last_date": ""})
        entry["count"] += count
        entry["last_date"] = today.isoformat()

    if kind == "group":
        states = await list_proactive_groups(PLATFORM_BOT_ID)
        allowed = {state.group_openid for state in states}
        infos = await get_group_info_map(PLATFORM_BOT_ID, list(usage))
        groups: List[Dict[str, Any]] = []
        for group_openid, entry in usage.items():
            if group_openid not in allowed:
                continue
            info = infos.get(group_openid)
            groups.append(
                {
                    "target_id": group_openid,
                    "group_name": info.group_name if info is not None else "",
                    "recent_count": entry["count"],
                    "last_date": entry["last_date"],
                }
            )
        groups.sort(key=lambda item: (item["last_date"], item["recent_count"]), reverse=True)
        return {
            "target_type": kind,
            "days": window,
            "total": len(groups),
            "interval_ms": proactive_interval_ms(kind),
            "targets": groups,
        }

    targets: List[Dict[str, Any]] = []
    for openid, entry in usage.items():
        if not _is_valid_openid(openid):
            continue
        targets.append(
            {
                "target_id": openid,
                "recent_count": entry["count"],
                "last_date": entry["last_date"],
            }
        )
    targets.sort(key=lambda item: (item["last_date"], item["recent_count"]), reverse=True)
    return {
        "target_type": kind,
        "days": window,
        "total": len(targets),
        "interval_ms": proactive_interval_ms(kind),
        "targets": targets,
    }


async def send_push_test(appid: str, target_type: Any, target_ids: Any, content: str) -> Dict[str, Any]:
    """向一个或多个测试用户 / 测试群逐个发送测试消息。"""
    row = _require_bot(appid)
    kind = _target_type(target_type)
    label = "测试用户" if kind == "direct" else "测试群"
    text = str(content or "").strip()
    if not text:
        raise PushError("请填写推送内容")
    targets: List[str] = []
    for item in target_ids if isinstance(target_ids, list) else []:
        target = str(item or "").strip()
        if not target:
            continue
        if not _is_valid_openid(target):
            raise PushError(f"{label} OpenID 格式不正确")
        if target not in targets:
            targets.append(target)
    if not targets:
        raise PushError(f"请填写{label} OpenID")
    if kind == "group":
        for target in targets:
            allowed = await get_proactive_permission(PLATFORM_BOT_ID, target)
            if allowed is not True:
                raise PushError(f"测试群 {target} 未在群状态中开启主动消息，不能推送")
    adapter = _adapter_for(row)
    extra = load_push_extra(row.appid)

    async def send_one(target: str) -> Dict[str, Any]:
        try:
            ok, message_id, error = await adapter.proactive.enqueue(
                kind,
                partial(_send_with, adapter, kind, target, text, extra),
            )
        except Exception as e:
            ok, message_id, error = False, "", str(e)
        logger.info(f"[QQBotUID] 批量推送测试: {kind}/{target} ok={ok} error={error!r}")
        return {"target_id": target, "ok": ok, "message_id": message_id, "error": error}

    try:
        results = await asyncio.gather(*(send_one(target) for target in targets))
    finally:
        with contextlib.suppress(Exception):
            await adapter.proactive.close()
        await adapter.tm.aclose()
    failed = [item for item in results if not item["ok"]]
    return {
        "ok": not failed,
        "sent": len(results) - len(failed),
        "failed": len(failed),
        "results": results,
    }


@dataclass(slots=True)
class PushJob:
    id: str
    appid: str
    target_type: str
    content: str
    targets: List[str]
    total: int
    sent: int = 0
    failed: int = 0
    status: str = "running"
    started_at: float = field(default_factory=time.time)
    finished_at: float = 0.0
    errors: List[Dict[str, str]] = field(default_factory=list)
    task: Optional["asyncio.Task[Any]"] = None

    def payload(self) -> Dict[str, Any]:
        return {
            "id": self.id,
            "appid": self.appid,
            "target_type": self.target_type,
            "total": self.total,
            "sent": self.sent,
            "failed": self.failed,
            "processed": self.sent + self.failed,
            "status": self.status,
            "started_at": self.started_at,
            "finished_at": self.finished_at,
            "errors": self.errors[-MAX_ERRORS:],
        }


class PushManager:
    """后台批量推送任务；同一机器人同一类型（私聊 / 群聊）同时只跑一个任务，按主动消息间隔逐条发送。"""

    def __init__(self) -> None:
        self._jobs: Dict[Tuple[str, str], PushJob] = {}

    def current(self, appid: str, target_type: str) -> Optional[Dict[str, Any]]:
        kind = str(target_type or "").strip().lower()
        if kind not in TARGET_TYPES:
            return None
        job = self._jobs.get((str(appid or "").strip(), kind))
        return job.payload() if job is not None else None

    def get(self, job_id: str) -> Optional[Dict[str, Any]]:
        job_id = str(job_id or "").strip()
        if not job_id:
            return None
        for job in self._jobs.values():
            if job.id == job_id:
                return job.payload()
        return None

    async def start(
        self,
        appid: str,
        target_type: Any,
        targets: List[str],
        content: str,
    ) -> Dict[str, Any]:
        row = _require_bot(appid)
        kind = _target_type(target_type)
        existing = self._jobs.get((row.appid, kind))
        if existing is not None and existing.status == "running":
            raise PushError("该机器人已有同类推送任务正在进行，请先等待完成或取消")
        text = str(content or "").strip()
        if not text:
            raise PushError("请填写推送内容")
        clean: List[str] = []
        seen: Set[str] = set()
        for item in targets or []:
            value = str(item or "").strip()
            if not _is_valid_openid(value):
                continue
            if value not in seen:
                seen.add(value)
                clean.append(value)
        if not clean:
            raise PushError("请选择或导入推送目标")
        if kind == "group":
            states = await list_proactive_groups(PLATFORM_BOT_ID)
            allowed = {state.group_openid for state in states}
            clean = [target for target in clean if target in allowed]
            if not clean:
                raise PushError("所选群都没有开启主动消息权限")
        job = PushJob(
            id=uuid.uuid4().hex,
            appid=row.appid,
            target_type=kind,
            content=text,
            targets=clean,
            total=len(clean),
        )
        job.task = asyncio.create_task(self._run(job, row), name=f"QQBotUID.push.{job.id}")
        self._jobs[(row.appid, kind)] = job
        logger.info(f"[QQBotUID] 批量推送开始: appid={row.appid} target={kind} total={job.total}")
        return job.payload()

    async def _run(self, job: PushJob, row: BotRow) -> None:
        adapter = _adapter_for(row)
        extra = load_push_extra(row.appid)
        inflight: Set[asyncio.Task] = set()

        async def tracked_send(target: str) -> Tuple[bool, str, str]:
            task = asyncio.current_task()
            if task is not None:
                inflight.add(task)
            try:
                return await _send_with(adapter, job.target_type, target, job.content, extra)
            finally:
                if task is not None:
                    inflight.discard(task)

        async def send_one(target: str) -> None:
            if job.status != "running":
                return
            try:
                ok, _, error = await adapter.proactive.enqueue(
                    job.target_type,
                    partial(tracked_send, target),
                )
            except Exception as e:
                ok, error = False, str(e)
            if ok:
                job.sent += 1
            else:
                job.failed += 1
                if len(job.errors) < MAX_ERRORS:
                    job.errors.append({"target": target, "error": error})
                logger.warning(f"[QQBotUID] 批量推送发送失败（{job.target_type}/{target}）: {error}")
            processed = job.sent + job.failed
            if processed % 500 == 0:
                logger.info(
                    f"[QQBotUID] 批量推送进度: {processed}/{job.total} 成功={job.sent} 失败={job.failed}"
                )

        try:
            await asyncio.gather(*(send_one(target) for target in job.targets))
            if job.status == "running":
                job.status = "done"
        except asyncio.CancelledError:
            if job.status == "running":
                job.status = "stopped"
            raise
        except Exception as e:
            job.status = "error"
            if len(job.errors) < MAX_ERRORS:
                job.errors.append({"target": "", "error": str(e)})
            logger.warning(f"[QQBotUID] 批量推送异常: {e}")
        finally:
            pending = [task for task in inflight if not task.done()]
            if pending:
                with contextlib.suppress(Exception):
                    await asyncio.gather(*pending, return_exceptions=True)
            job.finished_at = time.time()
            with contextlib.suppress(Exception):
                await adapter.proactive.close()
            with contextlib.suppress(Exception):
                await adapter.tm.aclose()
            logger.info(
                f"[QQBotUID] 批量推送结束: status={job.status} 成功={job.sent} 失败={job.failed} 总数={job.total}"
            )

    def stop(self, job_id: str) -> Dict[str, Any]:
        job_id = str(job_id or "").strip()
        job = next((item for item in self._jobs.values() if item.id == job_id), None)
        if job is None:
            raise PushError("推送任务不存在或已结束")
        if job.status != "running":
            return job.payload()
        job.status = "stopped"
        if job.task is not None and not job.task.done():
            job.task.cancel()
        return job.payload()

    def dismiss(self, job_id: str) -> Dict[str, Any]:
        """清除已结束任务的记录。"""
        job_id = str(job_id or "").strip()
        job = next((item for item in self._jobs.values() if item.id == job_id), None)
        if job is None:
            raise PushError("推送任务不存在或已结束")
        if job.status == "running":
            raise PushError("推送任务尚未结束，请先取消任务")
        self._jobs.pop((job.appid, job.target_type), None)
        return job.payload()


push_manager = PushManager()
