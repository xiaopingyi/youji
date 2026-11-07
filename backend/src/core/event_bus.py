"""运行事件唤醒总线：数据库仍是唯一事实源，总线只负责“立刻叫醒”。

同一进程内（桌面模式的 API + worker）用线程安全的内存订阅；
跨进程写入没有通知通道，SSE 端会回退到低频轮询。
"""

from __future__ import annotations

import asyncio
import logging
import threading
from typing import Any

from sqlalchemy import event as sa_event
from sqlalchemy.orm import Session

logger = logging.getLogger(__name__)

_SESSION_KEY = "_ops_agent_notify_runs"


class Subscription:
    """一次 SSE 连接的唤醒句柄；只能在创建它的事件循环里等待。"""

    def __init__(
        self,
        bus: "RunEventBus",
        run_id: str,
        loop: asyncio.AbstractEventLoop,
        event: asyncio.Event,
    ) -> None:
        self._bus = bus
        self._run_id = run_id
        self._loop = loop
        self._event = event

    def clear(self) -> None:
        self._event.clear()

    def is_set(self) -> bool:
        return self._event.is_set()

    async def wait(self) -> None:
        await self._event.wait()

    def close(self) -> None:
        self._bus._remove(self)


class RunEventBus:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._subscribers: dict[str, set[Subscription]] = {}

    def subscribe(self, run_id: str) -> Subscription:
        loop = asyncio.get_running_loop()
        subscription = Subscription(self, run_id, loop, asyncio.Event())
        with self._lock:
            self._subscribers.setdefault(run_id, set()).add(subscription)
        return subscription

    def publish(self, run_id: str) -> None:
        with self._lock:
            subscribers = tuple(self._subscribers.get(run_id, ()))
        for subscription in subscribers:
            try:
                subscription._loop.call_soon_threadsafe(subscription._event.set)
            except RuntimeError:
                # 事件循环已关闭，连接已经没用了
                subscription.close()

    def _remove(self, subscription: Subscription) -> None:
        with self._lock:
            items = self._subscribers.get(subscription._run_id)
            if items is None:
                return
            items.discard(subscription)
            if not items:
                self._subscribers.pop(subscription._run_id, None)

    def subscriber_count(self, run_id: str) -> int:
        with self._lock:
            return len(self._subscribers.get(run_id, ()))


run_event_bus = RunEventBus()


def mark_run_event(session: Session, run_id: str) -> None:
    """登记本次事务；提交后唤醒同一进程内的订阅者。"""
    pending = session.info.setdefault(_SESSION_KEY, set())
    pending.add(run_id)


@sa_event.listens_for(Session, "after_commit")
def _publish_after_commit(session: Session) -> None:
    for run_id in session.info.pop(_SESSION_KEY, ()):
        run_event_bus.publish(run_id)


@sa_event.listens_for(Session, "after_rollback")
def _drop_after_rollback(session: Session) -> None:
    session.info.pop(_SESSION_KEY, None)
