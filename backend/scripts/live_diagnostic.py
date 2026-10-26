"""真实链路的「告警 → 只读自动排查」端到端脚本。

与单测不同，这个脚本会：真 SSH 采样一台服务器 → 触发一条告警 → 由模型真实执行
只读排查 Run → 打印工具调用、策略判定与最终结论。默认使用临时 data dir + sqlite，
跑完不影响本机数据。

用法（在 backend 目录下）：

    OPS_AGENT_ENV_FILE=../.env .venv/bin/python scripts/live_diagnostic.py --alias xinjiapo
    # 指定要触发的指标与阈值（默认 memory.percent > 5，基本一定触发）
    ... --metric cpu.percent --threshold -1
    # 保留临时目录以便复盘
    ... --keep

前提：`.env` 或环境变量里配好模型（OPS_AGENT_BASE_URL/API_KEY/MODEL），且
`--alias` 指向的服务器在本机 SSH 可连通（脚本会临时登记这条服务器配置）。
"""

from __future__ import annotations

import argparse
import dataclasses
import os
import sys
import tempfile
import time
import traceback
from pathlib import Path


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="告警 → 只读自动排查的真实 E2E")
    parser.add_argument("--alias", required=True, help="要排查的服务器别名（本机 SSH 可达）")
    parser.add_argument(
        "--metric", default="memory.percent", help="触发告警的指标，默认 memory.percent"
    )
    parser.add_argument(
        "--threshold", type=float, default=5.0, help="阈值，默认 5（内存一般 10%%+）"
    )
    parser.add_argument("--cooldown", type=int, default=1, help="排查冷却分钟数")
    parser.add_argument("--keep", action="store_true", help="保留临时数据目录")
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    data_dir = Path(tempfile.mkdtemp(prefix="ops-live-diag-"))
    os.environ.setdefault("OPS_AGENT_DATA_DIR", str(data_dir))
    os.environ.setdefault("OPS_AGENT_STORAGE", "local")
    os.environ.setdefault("OPS_AGENT_MONITORING_ENABLED", "1")

    from core.checkpointer import open_checkpointer
    from core.db import init_db, make_engine, make_session_factory
    from core.executor import execute_run
    from core.llm import build_chat_client
    from core.secret_store import SecretBox
    from core.storage import ensure_database_url
    from core.tool_catalog import ToolCatalog
    from ops_agent.config import Settings, load_settings_env
    from ops_agent.ops.monitoring import sample_project
    from ops_agent.repo import SqlRepository
    from ops_agent.settings_service import SettingsService
    from ops_agent.tools import build_registry

    load_settings_env()
    base = Settings.from_env()
    if not (base.base_url and base.model):
        print("[!] 未配置模型：设置 OPS_AGENT_BASE_URL / OPS_AGENT_MODEL / OPS_AGENT_API_KEY")
        return 2
    settings = dataclasses.replace(
        ensure_database_url(base),
        monitoring_enabled=True,
        monitoring_auto_investigate=True,
        monitoring_auto_investigate_cooldown_minutes=max(1, args.cooldown),
        target_hosts=(args.alias,),
    )
    engine = make_engine(settings)
    init_db(engine)
    repo = SqlRepository(make_session_factory(engine))
    box = SecretBox()

    repo.create_model_provider(
        name="live-e2e",
        base_url=base.base_url,
        api_key_ciphertext=box.encrypt(base.api_key) if base.api_key else None,
        model=base.model,
        protocol="openai",
        enabled=True,
        is_default=True,
    )
    repo.create_server_target(
        alias=args.alias,
        name=args.alias,
        address=None,
        ssh_user=None,
        auth_method="agent",
        enabled=True,
        restartable_services=[],
        compat_mode="native",
    )
    workspace = repo.create_workspace(
        name="live-e2e 告警排查", description=None, folders=[], instructions=None
    )
    repo.add_project_resource(workspace.id, args.alias)
    repo.create_alert_rule(
        workspace_id=workspace.id,
        name="live-e2e 立即告警",
        metric=args.metric,
        comparator=">",
        threshold=args.threshold,
        recovery_threshold=args.threshold,
        consecutive=1,
        severity="critical",
        enabled=True,
        builtin=False,
    )
    settings_service = SettingsService(repo, box)

    started = time.time()
    sample = sample_project(
        repo,
        settings,
        workspace_id=workspace.id,
        notifier=None,
        settings_service=settings_service,
    )
    print(
        f"[1] 采样 {round(time.time() - started, 1)}s：server={sample['servers']} "
        f"samples={sample['sample_count']} transitions={sample['transitions']} "
        f"errors={sample['errors']}"
    )
    alerts = repo.list_alert_instances(workspace_id=workspace.id)
    if not alerts:
        print("[!] 没有产生告警：检查 --metric/--threshold 是否匹配真实数据")
        return 1
    alert = alerts[0]
    print(
        f"[2] 告警 {alert.metric} {alert.condition_state} {alert.severity} "
        f"value={alert.value} diagnostic_run_id={alert.diagnostic_run_id}"
    )
    if not alert.diagnostic_run_id:
        print("[!] 未创建只读 Run：确认 model_configured 与自动排查开关")
        return 1

    claimed = repo.claim_next_run()
    if claimed is None:
        print("[!] 没有可认领的运行")
        return 1
    client = build_chat_client(settings)
    catalog = ToolCatalog(build_registry(repo=repo))
    started = time.time()
    with open_checkpointer(settings) as checkpointer:
        execute_run(
            claimed.id,
            repo=repo,
            settings=settings,
            client=client,
            tools=catalog.all(),
            checkpointer=checkpointer,
            embedder=None,
            permission_mode="auto",
            model_locked=True,
            read_only_only=True,
            workspace=None,
        )
    run = repo.get_run(claimed.id)
    events = repo.list_events(claimed.id)
    tools_called: list[str] = []
    denied: list[str] = []
    for event in events:
        payload = event.payload or {}
        if event.kind == "tool_call":
            tools_called.append(str(payload.get("name")))
        if event.kind == "permission_decision" and payload.get("effect") == "deny":
            denied.append(f"{payload.get('tool')}: {payload.get('reason')}")
    approvals = repo.list_approvals(run.session_id)
    print(
        f"[3] 执行 {round(time.time() - started, 1)}s status={run.status} "
        f"error={run.error}"
    )
    print(f"    工具调用 {len(tools_called)} 次：{tools_called}")
    print(f"    被拒绝 {len(denied)} 次：{denied}")
    print(f"    审批 {len(approvals)} 个（只读链路应为 0）")
    answer = (run.answer or "").strip()
    print(f"[4] 结论 {len(answer)} 字：")
    print("\n".join("    " + line for line in answer.splitlines()[:12]))
    print(f"[5] 临时数据目录：{data_dir}")
    if not args.keep:
        print("    （加 --keep 可保留复盘）")
    return 0 if run.status == "succeeded" and answer else 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:
        traceback.print_exc()
        sys.exit(2)
