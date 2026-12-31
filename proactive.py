import time
import asyncio
import contextlib
from typing import Any, Set, Dict, List, Tuple, Callable, Optional, Awaitable

from gsuid_core.logger import logger

from .config import proactive_interval_ms

ProactiveJob = Callable[[], Awaitable[Any]]
# enqueue 进来的 future 用来把这条消息的发送结果 / 异常交还给调用方。
_QueueItem = Tuple[ProactiveJob, Optional["asyncio.Future[Any]"]]

# 群内回复与私聊回复的被动
PASSIVE_WINDOW_SECONDS = 3600.0
PASSIVE_REPLY_LIMIT = 5
PASSIVE_TRACK_LIMIT = 3


class PassiveWindow:
    """按会话缓存最近入站的 msg_id，容量上限按会话各自计算。"""

    def __init__(
        self,
        window: float = PASSIVE_WINDOW_SECONDS,
        limit: int = PASSIVE_TRACK_LIMIT,
        reply_limit: int = PASSIVE_REPLY_LIMIT,
    ) -> None:
        self.window = window
        self.limit = limit
        self.reply_limit = max(int(reply_limit), 1)
        self._seen: Dict[str, Tuple[float, int, str]] = {}
        self._by_scene: Dict[str, Set[str]] = {}

    def _remove(self, key: str) -> None:
        entry = self._seen.pop(key, None)
        if entry is None:
            return
        bucket = self._by_scene.get(entry[2])
        if bucket is None:
            return
        bucket.discard(key)
        if not bucket:
            self._by_scene.pop(entry[2], None)

    def mark(self, msg_id: str, scene: str = "") -> None:
        key = str(msg_id or "")
        if not key:
            return
        now = time.monotonic()
        scene_key = str(scene or "")
        hit = self._seen.get(key)
        if hit is not None and hit[2] != scene_key:
            self._remove(key)
        used = hit[1] if hit is not None else 0
        self._seen[key] = (now, used, scene_key)
        bucket = self._by_scene.setdefault(scene_key, set())
        bucket.add(key)
        overflow = len(bucket) - self.limit
        if overflow > 0:
            oldest = sorted(bucket, key=lambda k: self._seen[k][0])[:overflow]
            for old in oldest:
                self._remove(old)

    def remaining(self, msg_id: str) -> int:
        """还能被动回复几次；0 表示必须降级主动。"""
        key = str(msg_id or "")
        if not key:
            return 0
        entry = self._seen.get(key)
        if entry is None:
            return 0
        marked, used, _ = entry
        if time.monotonic() - marked > self.window:
            self._remove(key)
            return 0
        return max(self.reply_limit - used, 0)

    def take(self, msg_id: str, count: int = 1) -> bool:
        """预占被动额度；额度用完就从缓存池移出。"""
        need = max(int(count), 1)
        key = str(msg_id or "")
        if self.remaining(key) < need:
            return False
        marked, used, scene = self._seen[key]
        used += need
        if used >= self.reply_limit:
            self._remove(key)
        else:
            self._seen[key] = (marked, used, scene)
        return True

    def pick_available(self, msg_id: str, scene: str) -> str:
        """从同会话缓存池里取入站时间最新且仍有额度的 ID。"""
        key = str(msg_id or "")
        if not key or not scene:
            return ""
        bucket = self._by_scene.get(scene)
        if not bucket:
            return ""
        now = time.monotonic()
        best_key, best_ts = "", -1.0
        for candidate in bucket:
            if candidate == key:
                continue
            entry = self._seen.get(candidate)
            if entry is None:
                continue
            marked, used, _ = entry
            if now - marked > self.window or used >= self.reply_limit:
                continue
            if marked > best_ts:
                best_key, best_ts = candidate, marked
        return best_key

    def acquire(self, msg_id: str, scene: str = "") -> str:
        """优先用原 ID；不可用时换同会话最近可用的 ID；都没有返回空串。"""
        key = str(msg_id or "")
        if not key:
            return ""
        if self.take(key):
            return key
        fallback = self.pick_available(key, scene)
        if fallback and self.take(fallback):
            return fallback
        return ""

    def _prune(self, now: float) -> None:
        for key in [k for k, (ts, _, _) in self._seen.items() if now - ts > self.window]:
            self._remove(key)


class ProactiveLane:
    def __init__(self, scene: str, interval_ms: Optional[int] = None) -> None:
        self.scene = scene
        self._interval_ms = interval_ms
        self._queue: List[_QueueItem] = []
        self._worker: Optional["asyncio.Task[None]"] = None
        self._tasks: Set["asyncio.Task[Any]"] = set()
        self._last_sent = 0.0

    def submit(self, job: ProactiveJob, front: bool = False) -> None:
        self._enqueue(job, None, front)

    async def enqueue(self, job: ProactiveJob, front: bool = False) -> Any:
        """把一次主动发送排进队列，等它真正发完后原样返回 job 的返回值。"""
        loop = asyncio.get_running_loop()
        future: "asyncio.Future[Any]" = loop.create_future()
        self._enqueue(job, future, front)
        return await future

    def _enqueue(self, job: ProactiveJob, future: Optional["asyncio.Future[Any]"], front: bool) -> None:
        if front:
            self._queue.insert(0, (job, future))
        else:
            self._queue.append((job, future))
        if self._worker is None or self._worker.done():
            self._worker = asyncio.create_task(self._drain(), name=f"QQBotUID.proactive.{self.scene}")

    def interval_ms(self) -> int:
        """本车道的放行间隔；构造时传了就用传的，否则读配置。"""
        if self._interval_ms is not None:
            return max(int(self._interval_ms), 0)
        return proactive_interval_ms(self.scene)

    async def _drain(self) -> None:
        try:
            while self._queue:
                job, future = self._queue.pop(0)
                if future is not None and future.done():
                    continue
                try:
                    wait = self.interval_ms() / 1000 - (time.monotonic() - self._last_sent)
                    if wait > 0:
                        await asyncio.sleep(wait)
                except asyncio.CancelledError:
                    if future is not None and not future.done():
                        future.cancel()
                    raise
                if future is not None and future.done():
                    continue
                self._last_sent = time.monotonic()
                task = asyncio.create_task(self._run(job, future))
                self._tasks.add(task)
                task.add_done_callback(self._tasks.discard)
        finally:
            if not self._queue:
                self._worker = None

    async def _run(self, job: ProactiveJob, future: Optional["asyncio.Future[Any]"]) -> None:
        try:
            result = await job()
        except asyncio.CancelledError:
            if future is not None and not future.done():
                future.cancel()
            raise
        except Exception as e:
            if future is None:
                logger.warning(f"[QQBotUID] 主动消息发送异常({self.scene}): {e}")
            elif future.done():
                logger.warning(f"[QQBotUID] 主动消息队列({self.scene})发送异常且无人接收: {e!r}")
            else:
                future.set_exception(e)
            return
        if future is not None and not future.done():
            future.set_result(result)

    async def close(self) -> None:
        worker, self._worker = self._worker, None
        dropped = len(self._queue)
        while self._queue:
            _, queued = self._queue.pop(0)
            if queued is not None and not queued.done():
                queued.cancel()
        if worker is not None:
            worker.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await worker
        if dropped:
            logger.warning(f"[QQBotUID] 主动消息队列({self.scene})关闭，丢弃 {dropped} 条未放行的消息")
        tasks, self._tasks = self._tasks, set()
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)


class ProactiveDispatcher:
    def __init__(self) -> None:
        self.direct = ProactiveLane("direct")
        self.group = ProactiveLane("group")
        # 频道先不做主动消息间隔：间隔固定 0，提交即发，不提供配置项
        self.channel = ProactiveLane("channel", 0)

    def lane_for(self, target_type: Optional[str]) -> ProactiveLane:
        if target_type == "direct":
            return self.direct
        if target_type in {"channel", "sub_channel"}:
            return self.channel
        return self.group

    def submit(self, target_type: Optional[str], job: ProactiveJob, front: bool = False) -> None:
        self.lane_for(target_type).submit(job, front)

    async def enqueue(self, target_type: Optional[str], job: ProactiveJob, front: bool = False) -> Any:
        return await self.lane_for(target_type).enqueue(job, front)

    async def close(self) -> None:
        await asyncio.gather(self.direct.close(), self.group.close(), self.channel.close())
