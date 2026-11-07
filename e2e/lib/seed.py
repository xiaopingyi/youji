"""在隔离库里播种大会话数据：侧栏/快照的规模用例（D3/D4）共用。

用法：
  python e2e/lib/seed.py --data-dir DIR --title T --messages 320
  python e2e/lib/seed.py --data-dir DIR --title T --events 5200

只写临时库，且由用例自己创建标题，因此不和真实数据交互。
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

BACKEND_SRC = Path(__file__).resolve().parents[2] / "backend" / "src"
sys.path.insert(0, str(BACKEND_SRC))

from core.config import Settings  # noqa: E402
from sqlalchemy.engine import Engine

from core.db import make_engine, make_session_factory  # noqa: E402
from core.db.models.conversation import RunEventRecord  # noqa: E402
from core.storage import ensure_database_url  # noqa: E402
from ops_agent.repo import SqlRepository  # noqa: E402

THINKING_BLOCK = 10
TOOL_BLOCK = 10


def seed_messages(repo: SqlRepository, session_id: str, count: int) -> int:
    """按真实数据形态播种：每条用户消息对应一个 run，助手消息挂在 run 上。

    没有 run 关联时前端会把所有助手消息并进最后一轮，测到的不是真实渲染。
    """
    turns = max(1, count // 2)
    for index in range(turns):
        run = repo.create_run(
            session_id,
            f"E2E-D3-MSG-{index * 2} 压测消息正文，用于验证长会话的虚拟化与切换耗时。",
        )
        repo.add_message(
            session_id,
            "assistant",
            f"E2E-D3-MSG-{index * 2 + 1} 压测回答正文，用于验证长会话的虚拟化与切换耗时。",
            run_id=run.id,
        )
        repo.finish_run(run.id, status="succeeded", answer="E2E-D3 播种回答")
    return turns * 2


def seed_run_events(
    repo: SqlRepository, engine: Engine, session_id: str, count: int
) -> tuple[str, int]:
    run = repo.create_run(session_id, "E2E-D4 大会话事件压测")
    events: list[RunEventRecord] = []
    seq = 1
    thinking_text = "思考快照：" + ("排查思路与命令输出分析 " * 80)
    while len(events) < count:
        for _ in range(THINKING_BLOCK):
            seq += 1
            events.append(
                RunEventRecord(
                    run_id=run.id,
                    seq=seq,
                    kind="assistant_thinking",
                    payload={"content": thinking_text},
                )
            )
        for _ in range(TOOL_BLOCK):
            seq += 1
            events.append(
                RunEventRecord(
                    run_id=run.id,
                    seq=seq,
                    kind="tool_result",
                    payload={
                        "id": f"call_{seq}",
                        "name": "run_shell",
                        "content": f"E2E-D4-TOOL-{seq} 输出片段",
                    },
                )
            )
    with make_session_factory(engine)() as session:
        session.add_all(events[:count])
        session.commit()
    repo.finish_run(run.id, status="succeeded", answer="E2E-D4 播种完成")
    return run.id, count


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--data-dir", required=True)
    parser.add_argument("--title", required=True)
    parser.add_argument("--messages", type=int, default=0)
    parser.add_argument("--events", type=int, default=0)
    parser.add_argument("--workspace-id")
    parser.add_argument("--wiki-title")
    parser.add_argument("--wiki-content", default="")
    args = parser.parse_args()

    os.environ["OPS_AGENT_DATA_DIR"] = args.data_dir
    os.environ.setdefault("OPS_AGENT_STORAGE", "local")
    settings = ensure_database_url(Settings.from_env())
    engine = make_engine(settings)
    repo = SqlRepository(make_session_factory(engine))

    session = repo.create_session(
        title=args.title,
        permission_mode="full",
        workspace_id=args.workspace_id,
    )
    messages = seed_messages(repo, session.id, args.messages) if args.messages else 0
    run_id = None
    events = 0
    if args.events:
        run_id, events = seed_run_events(repo, engine, session.id, args.events)
    page_id = None
    if args.wiki_title:
        if not args.workspace_id:
            raise SystemExit("--wiki-title 需要同时提供 --workspace-id")
        page, _ = repo.upsert_wiki_page(
            workspace_id=args.workspace_id,
            scope_type="project",
            scope_id=args.workspace_id,
            category="manual",
            title=args.wiki_title,
            content_md=args.wiki_content,
        )
        page_id = page.id
    engine.dispose()
    print(
        json.dumps(
            {
                "session_id": session.id,
                "run_id": run_id,
                "messages": messages,
                "events": events,
                "wiki_page_id": page_id,
            },
            ensure_ascii=False,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
