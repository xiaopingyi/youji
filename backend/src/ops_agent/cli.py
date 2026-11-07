from __future__ import annotations

import argparse
from collections.abc import Sequence
import sys
import threading

from ops_agent.config import Settings, load_settings_env
from core.db import init_db, make_engine, make_session_factory
from ops_agent.diagnosis import diagnose
from ops_agent.doctor import collect_report
from core.embedding import EmbeddingClient, EmbeddingError, build_embedding_client
from core.llm import build_chat_client
from core.mcp_client import McpManager
from core.evaluation import evaluate_agents
from core.loop import run_agent
from core.rag import evaluate_retrieval, seed_sample_knowledge
from ops_agent.repo import SqlRepository
from core.checkpointer import open_checkpointer
from core.custom_tools import CustomToolService
from core.secret_store import SecretBox
from ops_agent.settings_service import ConfigurationError, SettingsService
from core.storage import ensure_database_url
from core.tool_catalog import ToolCatalog
from ops_agent.tools import build_registry
from ops_agent.worker import run_worker

KNOWN_COMMANDS = frozenset(
    {
        "doctor",
        "ask",
        "serve",
        "worker",
        "desktop",
        "connect",
        "record",
        "init-db",
        "seed-knowledge",
        "eval-retrieval",
        "eval-agents",
    }
)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="ops-agent")
    subparsers = parser.add_subparsers(dest="command", required=True)
    doctor_parser = subparsers.add_parser("doctor", help="check the local development environment")
    doctor_parser.add_argument("--json", action="store_true", help="print machine-readable output")
    ask_parser = subparsers.add_parser("ask", help="ask the agent a question (read-only tools)")
    ask_parser.add_argument("question", nargs="+", help="natural language question")
    serve_parser = subparsers.add_parser("serve", help="run the HTTP API")
    serve_parser.add_argument("--port", type=int, default=8787, help="API port (default 8787)")
    worker_parser = subparsers.add_parser("worker", help="run the background worker")
    worker_parser.add_argument("--once", action="store_true", help="process at most one run")
    desktop_parser = subparsers.add_parser("desktop", help="run API and worker in one process")
    desktop_parser.add_argument("--port", type=int, default=8787, help="API port (default 8787)")
    connect_parser = subparsers.add_parser(
        "connect", help="open an interactive SSH session through a configured target"
    )
    connect_parser.add_argument("--target-id", required=True)
    connect_parser.add_argument("--link-id")
    record_parser = subparsers.add_parser(
        "record", help="record an interactive login and draft an interaction profile"
    )
    record_parser.add_argument("--target-id", required=True)
    record_parser.add_argument("--recording-id", required=True)
    subparsers.add_parser("init-db", help="create database tables")
    subparsers.add_parser("seed-knowledge", help="ingest built-in sample documents")
    subparsers.add_parser("eval-retrieval", help="run retrieval evaluation on fixed cases")
    eval_parser = subparsers.add_parser(
        "eval-agents", help="A/B evaluate two published agents on fixed cases"
    )
    eval_parser.add_argument("--a", required=True, help="第一个智能体 ID（变体 A）")
    eval_parser.add_argument("--b", required=True, help="第二个智能体 ID（变体 B）")
    eval_parser.add_argument("--cases", default=None, help="自定义用例文件（JSONL）")
    return parser


def run_diagnosis(issue: str) -> int:
    load_settings_env()
    settings = Settings.from_env()
    missing = [
        name
        for name, value in (
            ("OPS_AGENT_BASE_URL", settings.base_url),
            ("OPS_AGENT_API_KEY", settings.api_key),
            ("OPS_AGENT_MODEL", settings.model),
        )
        if not value
    ]
    if missing:
        print(f"缺少配置：{', '.join(missing)}（请检查 .env 或环境变量）", file=sys.stderr)
        return 2

    client = build_chat_client(settings)
    result = diagnose(issue, client=client, settings=settings)
    print(f"[{result.severity}] {result.summary}")
    print(f"下一步：{result.next_action}")
    return 0


def run_ask(question: str) -> int:
    load_settings_env()
    settings = ensure_database_url(Settings.from_env())
    repo = SqlRepository(make_session_factory(make_engine(settings)))
    try:
        settings = SettingsService(repo, SecretBox()).resolve_runtime_settings(settings)
    except ConfigurationError as exc:
        print(str(exc), file=sys.stderr)
        return 2
    missing = [
        name
        for name, value in (
            ("OPS_AGENT_BASE_URL", settings.base_url),
            ("OPS_AGENT_MODEL", settings.model),
        )
        if not value
    ]
    if missing:
        print(f"缺少配置：{', '.join(missing)}（请检查设置或 .env）", file=sys.stderr)
        return 2

    client = build_chat_client(settings)
    try:
        embedder = build_embedding_client(settings)
    except EmbeddingError:
        embedder = None
    mcp_manager = McpManager(repo.list_mcp_servers(), SecretBox())
    mcp_manager.start()
    try:
        catalog = ToolCatalog(
            build_registry(repo=repo, embedder=embedder),
            mcp_manager.tools,
            CustomToolService(repo, SecretBox()).build_runtime_tools(),
        )
        answer = run_agent(
            question,
            client=client,
            settings=settings,
            tools=catalog.all(),
            embedder=embedder,
        )
    finally:
        mcp_manager.close()
    print(answer)
    return 0


def run_serve(port: int) -> int:
    import uvicorn

    load_settings_env()
    try:
        settings = ensure_database_url(Settings.from_env())
    except Exception:
        settings = None
    if settings is not None:
        local_sqlite = (settings.storage or "").lower() in {"local", "auto"} and (
            not settings.database_url or settings.database_url.startswith("sqlite")
        )
        if local_sqlite:
            print(
                "提示：当前版本仅支持本地 SQLite，请用 ops-agent desktop 单进程运行"
                "（API 与 Worker 分离需要先实现服务端同步方案）。",
                file=sys.stderr,
                flush=True,
            )
    uvicorn.run("ops_agent.api:app", host="127.0.0.1", port=port, log_level="info")
    return 0


def _init_database(settings: Settings, *, with_checkpoint: bool = True) -> None:
    engine = make_engine(settings)
    init_db(engine)
    repo = SqlRepository(make_session_factory(engine))
    SettingsService(repo, SecretBox()).seed_from_env(settings)
    if not with_checkpoint:
        return
    with open_checkpointer(settings) as _checkpointer:
        pass


def run_init_db() -> int:
    load_settings_env()
    settings = ensure_database_url(Settings.from_env())
    _init_database(settings)
    print("数据库表结构已就绪（含 LangGraph checkpoint 表）")
    return 0


def run_desktop(port: int) -> int:
    load_settings_env()
    settings = ensure_database_url(Settings.from_env())

    # Worker 自己会初始化 checkpoint；这里跳过，避免启动时重复做两次 setup
    _init_database(settings, with_checkpoint=False)
    # 桌面模式只有一个 Worker；启动时把上次进程遗留的 running 运行标记为失败，
    # 否则会话会永久显示「执行中」。
    try:
        repo = SqlRepository(make_session_factory(make_engine(settings)))
        recovered = repo.fail_orphaned_runs()
        if recovered:
            print(f"已回收 {recovered} 个上次中断的运行", flush=True)
    except Exception:
        print("回收中断运行失败，可在会话中手动停止", file=sys.stderr)
    worker_thread = threading.Thread(
        target=lambda: run_worker(standalone=False),
        name="ops-agent-worker",
        daemon=True,
    )
    worker_thread.start()

    import uvicorn

    from ops_agent.api import app as api_app

    print(f"桌面模式已启动：API http://127.0.0.1:{port} + 后台 Worker", flush=True)
    uvicorn.run(api_app, host="127.0.0.1", port=port, log_level="info")
    return 0


def _knowledge_deps() -> tuple[Settings, SqlRepository, EmbeddingClient] | None:
    load_settings_env()
    settings = ensure_database_url(Settings.from_env())
    repo = SqlRepository(make_session_factory(make_engine(settings)))
    try:
        settings = SettingsService(repo, SecretBox()).resolve_runtime_settings(settings)
        return settings, repo, build_embedding_client(settings)
    except (ConfigurationError, EmbeddingError) as exc:
        print(str(exc), file=sys.stderr)
        return None


def run_seed_knowledge() -> int:
    deps = _knowledge_deps()
    if deps is None:
        return 2
    _, repo, embedder = deps
    added = seed_sample_knowledge(repo, embedder)
    print(f"完成，新增 {added} 篇文档")
    return 0


def run_eval_retrieval() -> int:
    deps = _knowledge_deps()
    if deps is None:
        return 2
    _, repo, embedder = deps
    summary = evaluate_retrieval(repo, embedder, top_k=3)
    return 0 if summary["hit_rate"] > 0 else 1


def run_eval_agents(agent_a: str, agent_b: str, cases: str | None) -> int:
    deps = _knowledge_deps()
    if deps is None:
        return 2
    settings, repo, embedder = deps
    client = build_chat_client(settings)
    tools = build_registry(repo=repo, embedder=embedder)
    try:
        evaluate_agents(
            repo,
            client,
            settings,
            tools,
            agent_a_id=agent_a,
            agent_b_id=agent_b,
            cases_path=cases,
        )
    except ValueError as exc:
        print(str(exc), file=sys.stderr)
        return 1
    return 0


def run_connect(target_id: str, link_id: str | None = None) -> int:
    load_settings_env()
    settings = ensure_database_url(Settings.from_env())
    repo = SqlRepository(make_session_factory(make_engine(settings)))
    service = SettingsService(repo, SecretBox())
    try:
        target = service.resolve_target_runtime(target_id, link_id)
        from ops_agent.connect_session import open_interactive

        open_interactive(target)
    except Exception as exc:
        print(f"连接失败：{exc}", file=sys.stderr)
        return 1
    return 0


def run_record(target_id: str, recording_id: str) -> int:
    load_settings_env()
    settings = ensure_database_url(Settings.from_env())
    repo = SqlRepository(make_session_factory(make_engine(settings)))
    service = SettingsService(repo, SecretBox())
    from ops_agent.interaction_recorder import fail_recording, record_target

    try:
        target = service.resolve_target_runtime(target_id)
        result = record_target(target, recording_id, target_id=target_id)
    except Exception as exc:
        fail_recording(recording_id, str(exc))
        print(f"录制失败：{exc}", file=sys.stderr)
        return 1
    print()
    if result.get("status") == "failed":
        print(f"录制失败：{result.get('error')}", file=sys.stderr)
        return 1
    if result.get("warning"):
        print(f"提示：{result['warning']}")
    print(
        f"录制完成，共 {len(result.get('steps') or [])} 步；"
        "请回到 Ops Agent 查看并保存交互流程草稿。"
    )
    return 0


def main(argv: Sequence[str] | None = None) -> int:
    args_list = list(sys.argv[1:] if argv is None else argv)

    if args_list and args_list[0] not in KNOWN_COMMANDS and not args_list[0].startswith("-"):
        return run_diagnosis(" ".join(args_list))

    args = build_parser().parse_args(args_list)
    if args.command == "doctor":
        report = collect_report()
        print(report.to_json() if args.json else report.to_text())
        return 0 if report.ready else 1
    if args.command == "ask":
        return run_ask(" ".join(args.question))
    if args.command == "serve":
        return run_serve(args.port)
    if args.command == "worker":
        return run_worker(once=args.once)
    if args.command == "desktop":
        return run_desktop(args.port)
    if args.command == "connect":
        return run_connect(args.target_id, args.link_id)
    if args.command == "record":
        return run_record(args.target_id, args.recording_id)
    if args.command == "init-db":
        return run_init_db()
    if args.command == "seed-knowledge":
        return run_seed_knowledge()
    if args.command == "eval-retrieval":
        return run_eval_retrieval()
    if args.command == "eval-agents":
        return run_eval_agents(args.a, args.b, args.cases)
    return 2
