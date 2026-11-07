"""运行事件总线：提交后即时唤醒，回滚不唤醒。"""

from __future__ import annotations

import asyncio
import threading
from pathlib import Path

from core.db import init_db, make_engine, make_session_factory
from core.event_bus import RunEventBus, run_event_bus
from ops_agent.config import Settings
from ops_agent.repo import SqlRepository


def _repo(tmp_path: Path) -> SqlRepository:
    settings = Settings(
        database_url=f"sqlite:///{tmp_path / 'events.db'}",
        storage="local",
        target_hosts=("xinjiapo",),
    )
    engine = make_engine(settings)
    init_db(engine)
    return SqlRepository(make_session_factory(engine))


def test_publish_wakes_subscriber_from_thread() -> None:
    bus = RunEventBus()

    async def scenario() -> None:
        subscription = bus.subscribe("run-1")
        assert bus.subscriber_count("run-1") == 1
        threading.Thread(target=bus.publish, args=("other-run",)).start()
        await asyncio.sleep(0.05)
        assert not subscription.is_set()
        threading.Thread(target=bus.publish, args=("run-1",)).start()
        await asyncio.wait_for(subscription.wait(), timeout=2)
        subscription.close()
        assert bus.subscriber_count("run-1") == 0

    asyncio.run(scenario())


def test_committed_event_wakes_subscriber(tmp_path: Path) -> None:
    repo = _repo(tmp_path)
    session = repo.create_session(title="事件总线")
    run = repo.create_run(session.id, "hello")

    async def scenario() -> None:
        subscription = run_event_bus.subscribe(run.id)
        try:
            seq = await asyncio.to_thread(
                repo.append_event, run.id, "status", {"status": "running"}
            )
            assert seq > 0
            await asyncio.wait_for(subscription.wait(), timeout=2)
        finally:
            subscription.close()

    asyncio.run(scenario())


def test_rolled_back_event_does_not_wake(tmp_path: Path) -> None:
    repo = _repo(tmp_path)
    session = repo.create_session(title="回滚")
    run = repo.create_run(session.id, "hello")

    def write_and_rollback() -> None:
        with repo._sf() as db:
            repo._append_event(db, run.id, "status", {"status": "running"})
            db.rollback()

    async def scenario() -> None:
        subscription = run_event_bus.subscribe(run.id)
        try:
            await asyncio.to_thread(write_and_rollback)
            await asyncio.sleep(0.1)
            assert not subscription.is_set()
        finally:
            subscription.close()

    asyncio.run(scenario())
