"""AI 运维手册：基于采集事实的模型综述，保留证据引用与推断标记。"""

from __future__ import annotations

import json
from datetime import datetime, timezone
from typing import Any

from email.utils import parsedate_to_datetime

from core.llm import build_chat_client
from ops_agent.ops.wiki import CATEGORY_TITLES

AI_CATEGORY = "manual"
AI_PROMPT_VERSION = "ai-wiki-v1"
MAX_FACTS_IN_PROMPT = 80
MAX_LIST_ITEMS = 60
MAX_STRING_LENGTH = 400
SENSITIVE_KEY_PARTS = (
    "password",
    "passwd",
    "secret",
    "token",
    "credential",
    "private_key",
    "api_key",
    "access_key",
)
# 配置原文体积大，只让模型看摘要（路径、站点与解析结果），不塞进 prompt
PROMPT_EXCLUDED_FACT_KEYS = {"deploy_scripts", "nginx_configs"}

SERVER_SYSTEM_PROMPT = """你是资深 SRE 和运维架构师。你会收到一台服务器的只读采集事实，请生成中文 Markdown 运维手册。

硬性要求：
1. 只能使用提供的事实。事实没有覆盖的内容必须写“未知/未采集”，不得编造主机角色、业务归属、服务依赖或公网暴露。
2. 每个事实性结论后附证据标记，格式：`[事实: <key> @ <observed_at>]`。
3. 任何推测必须单独使用引用块标注：`> 推断：...`，并说明依据与不确定性。
4. 不得输出密码、密钥、Token 或任何凭据；发现疑似敏感字段时只写“已脱敏”。
5. 只输出以下二级标题，不要输出一级标题，也不要输出代码围栏：
## 1. 服务器画像
## 2. 架构与依赖
## 3. 服务与端口
## 4. 性能与容量
## 5. 安全与合规
## 6. 故障排查建议
## 7. 未知与待补采
6. 面向值班工程师，语言简洁：全文控制在 1800 字以内，每节最多 5 个要点，表格最多 6 行；证据索引由系统追加，不要自己写。
7. 排障建议必须可执行且只包含只读排查，不给出破坏性操作。"""

SERVER_HEADINGS = (
    "## 1.",
    "## 2.",
    "## 3.",
    "## 4.",
    "## 5.",
    "## 6.",
    "## 7.",
)

PROJECT_SYSTEM_PROMPT = """你是资深 SRE 和运维架构师。你会收到一个项目下各服务器的采集事实摘要，请生成中文 Markdown 项目运维手册。

硬性要求：
1. 只能使用提供的摘要。缺失信息写“未知/未采集”，不得编造业务架构、服务依赖或网络拓扑。
2. 每个事实性结论后附证据标记，格式：`[事实: <server_id>.<key> @ <observed_at>]`。
3. 任何推测必须单独使用引用块标注：`> 推断：...`，并说明依据与不确定性。
4. 不得输出密码、密钥、Token 或任何凭据。
5. 只输出以下二级标题，不要输出一级标题，也不要输出代码围栏：
## 1. 项目画像
## 2. 服务器分组与角色
## 3. 架构与依赖
## 4. 风险热点
## 5. 排障入口
## 6. 未知与待补采
6. 面向值班工程师，语言简洁：全文控制在 1500 字以内，每节最多 5 个要点，表格最多 6 行；证据索引由系统追加，不要自己写。
7. 排障建议只包含只读排查。
8. 「架构与依赖」一节必须优先使用摘要中的 `domains`、`dependencies`、`compose_services`、`exposed_ports`、`cert_days_min`、`containers` 字段：写清谁对外提供服务、依赖哪个数据库/缓存、哪些证书即将到期；没有采集到的连接不得补全。"""

PROJECT_HEADINGS = (
    "## 1.",
    "## 2.",
    "## 3.",
    "## 4.",
    "## 5.",
    "## 6.",
)


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(value: Any) -> str:
    if isinstance(value, datetime):
        return value.astimezone(timezone.utc).isoformat()
    return str(value or "")


def _sensitive_key(key: str) -> bool:
    lowered = key.lower()
    return any(part in lowered for part in SENSITIVE_KEY_PARTS)


def _compact(value: Any, depth: int = 0) -> Any:
    if depth > 4:
        return "…"
    if isinstance(value, str):
        return value[:MAX_STRING_LENGTH]
    if isinstance(value, (int, float, bool)) or value is None:
        return value
    if isinstance(value, list):
        items = [_compact(item, depth + 1) for item in value[:MAX_LIST_ITEMS]]
        if len(value) > MAX_LIST_ITEMS:
            items.append(f"…共 {len(value)} 项")
        return items
    if isinstance(value, dict):
        result: dict[str, Any] = {}
        for index, (key, item) in enumerate(value.items()):
            if index >= MAX_FACTS_IN_PROMPT or _sensitive_key(str(key)):
                continue
            result[str(key)] = _compact(item, depth + 1)
        return result
    return str(value)[:MAX_STRING_LENGTH]


def _chat(
    client: Any,
    runtime: Any,
    *,
    system: str,
    user: str,
    max_tokens: int,
    required_headings: tuple[str, ...],
) -> str:
    current_user = user
    missing: list[str] = []
    truncated = False
    for attempt in range(2):
        options: dict[str, Any] = {
            "model": runtime.model,
            "temperature": 0.2,
            "max_tokens": max_tokens if attempt == 0 else min(max_tokens + 2200, 8000),
            "messages": [
                {"role": "system", "content": system},
                {"role": "user", "content": current_user},
            ],
        }
        effort = getattr(runtime, "reasoning_effort", None)
        if effort:
            options["reasoning_effort"] = effort
        response = client.chat.completions.create(**options)
        choices = getattr(response, "choices", None) or []
        if not choices:
            raise ValueError("模型未返回内容")
        choice = choices[0]
        content = (choice.message.content or "").strip()
        if not content:
            raise ValueError("模型返回了空内容")
        content = _strip_code_fence(content)[:60000]
        missing = [heading for heading in required_headings if heading not in content]
        truncated = getattr(choice, "finish_reason", None) == "length"
        if not missing and not truncated:
            return content
        if attempt == 0:
            reason = "输出被截断" if truncated else "缺少章节 " + "、".join(missing)
            current_user = (
                f"{user}\n\n上一次{reason}。请压缩表述并确保以下标题全部出现，"
                f"每节不超过 5 条要点：{'、'.join(required_headings)}。"
            )
    reason = "输出被截断" if truncated else "缺少章节 " + "、".join(missing)
    raise ValueError(f"模型输出不完整：{reason}")


def _strip_code_fence(text: str) -> str:
    stripped = text.strip()
    if not stripped.startswith("```"):
        return stripped
    lines = stripped.splitlines()
    if lines and lines[0].startswith("```"):
        lines = lines[1:]
    if lines and lines[-1].strip() == "```":
        lines = lines[:-1]
    return "\n".join(lines).strip()


def _strip_model_evidence_index(text: str) -> str:
    marker = "\n## 证据索引"
    index = text.find(marker)
    return text[:index].rstrip() if index >= 0 else text


def _server_evidence(repo: Any, workspace_id: str, server_id: str) -> dict[str, Any]:
    facts = repo.list_facts(workspace_id, server_id)
    resource = repo.get_project_resource(workspace_id, server_id)
    evidence = []
    for fact in facts:
        if _sensitive_key(fact.fact_key):
            continue
        if fact.fact_key in PROMPT_EXCLUDED_FACT_KEYS:
            continue
        if len(evidence) >= MAX_FACTS_IN_PROMPT:
            break
        evidence.append(
            {
                "key": fact.fact_key,
                "category": fact.category,
                "observed_at": _iso(fact.observed_at),
                "value": _compact(fact.value),
            }
        )
    latest = max(
        (fact.observed_at for fact in facts if fact.observed_at is not None),
        default=None,
    )
    return {
        "server_id": server_id,
        "role": getattr(resource, "role", None),
        "environment": getattr(resource, "environment", None),
        "fact_count": len(facts),
        "alert_count": repo.count_active_alerts(workspace_id, server_id),
        "last_observed": _iso(latest) if latest else None,
        "facts": evidence,
        "observed_facts": facts,
    }


def _server_summary(evidence: dict[str, Any]) -> dict[str, Any]:
    values = {
        item["key"]: item["value"]
        for item in evidence["facts"]
    }
    ports = values.get("ports") or []
    running = values.get("running") or []
    failed = values.get("failed") or []
    disks = values.get("disks") or []
    max_disk = 0.0
    for disk in disks if isinstance(disks, list) else []:
        try:
            max_disk = max(max_disk, float(str(disk.get("use_percent") or "0").rstrip("%")))
        except (AttributeError, TypeError, ValueError):
            continue
    sites = values.get("nginx_sites") or []
    certs = values.get("certs") or []
    containers = values.get("containers") or []
    compose_services = values.get("compose_services") or []
    container_env = values.get("container_env") or []
    middleware = values.get("middleware") or []
    exposed = [
        item
        for item in (ports if isinstance(ports, list) else [])
        if str(item.get("address") or "").startswith("0.0.0.0")
    ]
    cert_days: list[int] = []
    for cert in certs if isinstance(certs, list) else []:
        try:
            expires = parsedate_to_datetime(str(cert.get("not_after") or ""))
            cert_days.append((expires - _now()).days)
        except (TypeError, ValueError):
            continue
    return {
        "server_id": evidence["server_id"],
        "role": evidence.get("role"),
        "environment": evidence.get("environment"),
        "os": values.get("os.name"),
        "uptime": values.get("uptime"),
        "running_services": len(running) if isinstance(running, list) else 0,
        "failed_services": len(failed) if isinstance(failed, list) else 0,
        "listening_ports": len(ports) if isinstance(ports, list) else 0,
        "exposed_ports": [
            f"{item.get('port')}/{item.get('proto')}" for item in exposed
        ][:8],
        "max_disk_percent": round(max_disk, 1),
        "domains": [
            str(name)
            for site in sites if isinstance(site, dict)
            for name in (site.get("server_names") or [])
            if name not in {"_", "localhost", "127.0.0.1"}
        ][:6],
        "cert_days_min": min(cert_days) if cert_days else None,
        "middleware": [
            str(item.get("name")) for item in middleware if isinstance(item, dict)
        ][:8],
        "containers": [
            {
                "name": item.get("name"),
                "image": item.get("image"),
                "status": item.get("status"),
            }
            for item in containers
            if isinstance(item, dict)
        ][:8],
        "compose_services": [
            {
                "name": item.get("name"),
                "depends_on": item.get("depends_on"),
            }
            for item in compose_services
            if isinstance(item, dict)
        ][:8],
        "dependencies": [
            f"{item.get('container') or '—'} · {item.get('key')}"
            for item in container_env
            if isinstance(item, dict)
        ][:8],
        "cron_count": len(values.get("cron") or []),
        "timer_count": len(values.get("timers") or []),
        "active_alerts": evidence["alert_count"],
        "last_observed": evidence.get("last_observed"),
        "fact_count": evidence["fact_count"],
    }


def _evidence_table(evidence: dict[str, Any]) -> str:
    rows = ["| 事实键 | 分类 | 观测时间 |", "| --- | --- | --- |"]
    for item in evidence["facts"][:MAX_FACTS_IN_PROMPT]:
        rows.append(
            "| `{}` | {} | {} |".format(
                str(item["key"]).replace("|", "\\|"),
                CATEGORY_TITLES.get(item["category"], item["category"]),
                item["observed_at"] or "—",
            )
        )
    return "\n".join(rows)


def generate_server_manual(
    repo: Any,
    *,
    client: Any,
    runtime: Any,
    workspace_id: str,
    server_id: str,
    workspace_name: str,
) -> Any:
    evidence = _server_evidence(repo, workspace_id, server_id)
    facts = evidence["facts"]
    user_prompt = "\n".join(
        [
            f"项目：{workspace_name}",
            f"服务器：{server_id}",
            f"人工登记角色/环境：{evidence.get('role') or evidence.get('environment') or '未登记'}",
            f"活动告警数：{evidence['alert_count']}",
            f"最后采集：{evidence.get('last_observed') or '未采集'}",
            f"事实数量：{evidence['fact_count']}",
            "",
            "事实清单（JSON）：",
            json.dumps(facts, ensure_ascii=False, separators=(",", ":")),
        ]
    )
    content = _strip_model_evidence_index(
        _chat(
            client,
            runtime,
            system=SERVER_SYSTEM_PROMPT,
            user=user_prompt,
            max_tokens=4200,
            required_headings=SERVER_HEADINGS,
        )
    )
    now = _now()
    header = "\n".join(
        [
            f"# {server_id} · AI 运维手册",
            "",
            f"> **AI 生成**：模型 `{runtime.model}` 基于 {evidence['fact_count']} 条采集事实生成于 {now.isoformat()}。",
            "> 本页包含模型推断，关键状态请重新采集确认；确定性事实以对应服务器页面为准。",
            "",
            content,
            "",
            "---",
            "",
            "## 证据索引",
            "",
            _evidence_table(evidence),
        ]
    )
    page, _ = repo.upsert_wiki_page(
        workspace_id=workspace_id,
        scope_type="server",
        scope_id=server_id,
        category=AI_CATEGORY,
        title=f"{server_id} · AI 运维手册",
        content_md=header,
        content_json={
            "ai": True,
            "model": runtime.model,
            "prompt_version": AI_PROMPT_VERSION,
            "generated_at": now.isoformat(),
            "fact_count": evidence["fact_count"],
            "alert_count": evidence["alert_count"],
            "last_observed": evidence.get("last_observed"),
        },
        freshness_at=now,
    )
    return page


def generate_project_manual(
    repo: Any,
    *,
    client: Any,
    runtime: Any,
    workspace_id: str,
    workspace_name: str,
    server_ids: list[str],
) -> Any:
    summaries = []
    for server_id in server_ids:
        evidence = _server_evidence(repo, workspace_id, server_id)
        summaries.append(_server_summary(evidence))
    user_prompt = "\n".join(
        [
            f"项目：{workspace_name}",
            f"服务器数量：{len(summaries)}",
            "",
            "服务器事实摘要（JSON）：",
            json.dumps(summaries, ensure_ascii=False, separators=(",", ":")),
        ]
    )
    content = _strip_model_evidence_index(
        _chat(
            client,
            runtime,
            system=PROJECT_SYSTEM_PROMPT,
            user=user_prompt,
            max_tokens=3400,
            required_headings=PROJECT_HEADINGS,
        )
    )
    now = _now()
    table = ["| 服务器 | 事实数 | 最后采集 |", "| --- | --- | --- |"]
    for item in summaries:
        table.append(
            f"| {item['server_id']} | {item['fact_count']} | {item.get('last_observed') or '未采集'} |"
        )
    header = "\n".join(
        [
            f"# {workspace_name} · AI 运维手册",
            "",
            f"> **AI 生成**：模型 `{runtime.model}` 基于 {len(summaries)} 台服务器的采集事实生成于 {now.isoformat()}。",
            "> 本页包含模型推断，关键状态请重新采集确认；确定性事实以项目概览和服务器页面为准。",
            "",
            content,
            "",
            "---",
            "",
            "## 证据索引",
            "",
            "\n".join(table),
        ]
    )
    page, _ = repo.upsert_wiki_page(
        workspace_id=workspace_id,
        scope_type="project",
        scope_id=workspace_id,
        category=AI_CATEGORY,
        title=f"{workspace_name} · AI 运维手册",
        content_md=header,
        content_json={
            "ai": True,
            "model": runtime.model,
            "prompt_version": AI_PROMPT_VERSION,
            "generated_at": now.isoformat(),
            "server_count": len(summaries),
        },
        freshness_at=now,
    )
    return page


def run_ai_wiki_job(
    repo: Any,
    *,
    job: Any,
    settings: Any,
    settings_service: Any,
    client: Any | None = None,
) -> dict[str, Any]:
    workspace_id = str(job.workspace_id or "")
    workspace = repo.get_workspace(workspace_id)
    if workspace is None:
        raise ValueError("项目不存在")
    if getattr(workspace, "archived_at", None) is not None:
        raise ValueError("项目已归档")
    runtime = settings_service.resolve_runtime_settings(settings)
    actual_client = client or build_chat_client(runtime)
    payload = dict(job.payload or {})
    from ops_agent.ops.scope import project_server_ids

    servers = list(payload.get("servers") or project_server_ids(repo, workspace_id))
    if not servers:
        raise ValueError("项目尚未绑定服务器")
    errors: list[str] = []
    pages: list[str] = []
    for index, server_id in enumerate(servers, start=1):
        try:
            page = generate_server_manual(
                repo,
                client=actual_client,
                runtime=runtime,
                workspace_id=workspace_id,
                server_id=server_id,
                workspace_name=getattr(workspace, "name", None) or "项目",
            )
            pages.append(page.id)
        except Exception as exc:
            errors.append(f"{server_id}: {type(exc).__name__}: {exc}"[:400])
        repo.update_ops_job(
            job.id,
            progress={
                "done": index,
                "planned": len(servers),
                "succeeded": len(pages),
                "failed": len(errors),
            },
        )
    try:
        project_page = generate_project_manual(
            repo,
            client=actual_client,
            runtime=runtime,
            workspace_id=workspace_id,
            workspace_name=getattr(workspace, "name", None) or "项目",
            server_ids=servers,
        )
        pages.append(project_page.id)
    except Exception as exc:
        errors.append(f"project: {type(exc).__name__}: {exc}"[:400])
    if not pages:
        status = "failed"
    elif errors:
        status = "partial"
    else:
        status = "succeeded"
    return {
        "status": status,
        "pages": pages,
        "errors": errors,
        "model": runtime.model,
        "servers": servers,
    }