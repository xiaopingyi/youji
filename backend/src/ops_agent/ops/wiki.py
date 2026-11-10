"""确定性 Wiki 投影：事实 → Markdown 页面，不调用模型。"""

from __future__ import annotations

import re
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from typing import Any

CATEGORY_TITLES = {
    "identity": "身份与访问",
    "services": "服务与端口",
    "deploy": "部署与更新",
    "network": "网络与暴露面",
    "storage": "存储与容量",
    "runtime": "运行时与依赖",
    "security": "安全与合规",
    "monitoring": "监控与健康",
    "changes": "变更与事件",
}

CATEGORY_ORDER = tuple(CATEGORY_TITLES)


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _cell(value: Any, limit: int = 80) -> str:
    text = str(value if value is not None else "—")
    text = text.replace("\n", " ").replace("|", "\\|")
    if len(text) > limit:
        text = text[: limit - 1] + "…"
    return text or "—"


def _unique_values(values: list[Any]) -> list[str]:
    result: list[str] = []
    for value in values:
        text = str(value or "").strip()
        if text and text not in result:
            result.append(text)
    return result


def _table(headers: list[str], rows: list[list[Any]]) -> str:
    lines = [
        "| " + " | ".join(headers) + " |",
        "| " + " | ".join(["---"] * len(headers)) + " |",
    ]
    for row in rows:
        lines.append("| " + " | ".join(_cell(item) for item in row) + " |")
    return "\n".join(lines)


def _fact_map(facts: list[Any]) -> dict[str, Any]:
    return {fact.fact_key: fact.value for fact in facts}


def _latest(facts: list[Any]) -> datetime | None:
    values = [fact.observed_at for fact in facts if fact.observed_at is not None]
    return max(values) if values else None


def _stale_count(facts: list[Any], now: datetime) -> int:
    return sum(
        1
        for fact in facts
        if getattr(fact, "expires_at", None) is not None
        and fact.expires_at < now
    )


def _display_time(value: Any) -> str:
    if value is None:
        return "尚未采集"
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")


def _first_address(value: Any) -> str:
    """ip -brief 的 addresses 文本里挑出第一个带前缀长度的地址。"""
    for token in str(value or "").split():
        if "/" in token and ("." in token or ":" in token):
            return token
    return ""


def _percent(value: Any) -> float:
    try:
        return float(str(value or "0").rstrip("%"))
    except ValueError:
        return 0.0


def _header(server_id: str, title: str, facts: list[Any]) -> str:
    latest = _latest(facts)
    observed = _display_time(latest)
    stale = _stale_count(facts, _now())
    suffix = f"；其中 {stale} 项已过期" if stale else ""
    return (
        f"# {server_id} · {title}\n\n"
        f"> 最后采集：{observed}{suffix}\n"
        "> 本页由只读采集器确定性生成，不包含模型推断。\n"
    )


def _empty() -> str:
    return (
        "> 尚未采集。点击刷新后只读采集服务器实际情况；"
        "没有数据时不展示健康结论。\n"
    )


HANDBOOK_TITLES = {
    "identity": "基本信息",
    "middleware": "中间件",
    "dependencies": "服务依赖",
    "deploy": "部署与更新",
    "nginx": "站点与入口",
    "services": "服务与端口",
    "network": "网络与暴露面",
    "storage": "存储与容量",
    "runtime": "运行时与任务",
    "security": "安全与合规",
    "health": "资源与进程",
    "monitoring": "监控与健康",
    "changes": "变更与事件",
    "runbook": "值班手册",
}

HANDBOOK_ORDER = (
    "identity",
    "deploy",
    "nginx",
    "services",
    "dependencies",
    "middleware",
    "network",
    "storage",
    "runtime",
    "security",
    "health",
    "monitoring",
    "changes",
    "runbook",
)

MONITORING_FALLBACK = "> 监控模块尚未启用或尚未采集。\n"

SECTION_SOURCES = {
    "identity": "OS 发行版、内核、架构、CPU 核数/型号、内存总量、运行时长",
    "middleware": "PATH 内常见中间件二进制与版本",
    "dependencies": "compose 服务声明、容器依赖类环境变量",
    "deploy": "应用进程、启动/更新脚本、rc.local、部署目录与更新步骤",
    "nginx": "nginx -T 实际配置文件、server/location/upstream、站点根目录与转发",
    "services": "systemd 运行/失败单元、监听端口",
    "network": "网卡、路由、DNS",
    "storage": "df、inode、挂载点",
    "runtime": "Java/Python/Node 版本、cron、systemd timer、时间同步",
    "security": "当前用户、sshd 指令、登录用户、sudo、防火墙、登录失败、补丁",
    "health": "内存与 swap、TOP 进程、文件句柄、OOM、重启需求",
    "monitoring": "采样指标摘要、告警、采样缺口",
    "changes": "系统启动时间、最近登录",
    "runbook": "由服务、端口、站点与编排文件确定性生成",
}


def _strip_page_header(markdown: str) -> str:
    lines = markdown.splitlines()
    index = 0
    if lines and lines[0].startswith("# "):
        index = 1
    while index < len(lines) and (
        not lines[index].strip() or lines[index].startswith(">")
    ):
        index += 1
    return "\n".join(lines[index:]).strip() + "\n"


def _code_block(text: str, language: str = "") -> str:
    body = "\n".join(text.strip().splitlines()[:60])
    return f"````{language}\n{body}\n````\n"


def _render_middleware(values: dict[str, Any]) -> str:
    middleware = values.get("middleware") or []
    containers = values.get("containers") or []
    parts: list[str] = []
    if middleware:
        parts.append(
            f"### 已安装（{len(middleware)}）\n\n"
            + _table(
                ["名称", "可执行文件", "版本"],
                [
                    [item.get("name"), item.get("path"), item.get("version") or "—"]
                    for item in middleware
                ],
            )
            + "\n"
        )
    else:
        parts.append("### 已安装\n\n> 未在 PATH 中找到常见中间件。\n")
    if containers:
        parts.append(
            f"### 容器（{len(containers)}）\n\n"
            + _table(
                ["容器", "镜像", "端口映射"],
                [
                    [
                        item.get("name"),
                        item.get("image"),
                        item.get("ports") or "—",
                    ]
                    for item in containers
                ],
            )
            + "\n"
        )
    elif any(
        str(item.get("name") or "").lower() in {"docker", "podman"}
        for item in middleware
    ):
        parts.append(
            "### 容器（0）\n\n"
            "> Docker 已安装，当前未发现运行或停止的容器"
            "（或当前用户无权限读取）。\n"
        )
    return "\n".join(parts)


def _script_named(values: dict[str, Any], name: str) -> dict[str, Any] | None:
    for item in values.get("startup_scripts") or []:
        path = str(item.get("path") or "")
        if path.rsplit("/", 1)[-1] == name:
            return item
    return None


def _script_dir(item: dict[str, Any] | None) -> str:
    path = str((item or {}).get("path") or "")
    return path.rsplit("/", 1)[0] if "/" in path else ""


def _rc_service_names(values: dict[str, Any]) -> list[str]:
    names: list[str] = []
    for line in values.get("rc_local") or []:
        match = re.search(r"service\.sh\s+\w+\s+([A-Za-z0-9_.-]+)", str(line))
        if match and match.group(1) not in names:
            names.append(match.group(1))
    return names


def _jar_from_cmd(cmd: str) -> str:
    tokens = re.findall(r"[^\s]+\.jar", cmd or "")
    candidates = [
        token
        for token in tokens
        if "javaagent" not in token and not token.endswith("agent.jar")
    ]
    if candidates:
        return candidates[-1]
    return tokens[-1] if tokens else ""


def _is_app_process(proc: dict[str, Any]) -> bool:
    text = " ".join(
        str(proc.get(key) or "") for key in ("cwd", "exe", "cmd")
    )
    return any(
        root in text for root in ("/home/", "/opt/", "/data/", "/srv/", "/app/")
    )


def _app_name_for_jar(jar: str, known: list[str]) -> str:
    base = jar.rsplit("/", 1)[-1]
    stem = re.sub(r"\.jar$", "", base)
    for name in known:
        if stem == name or stem.startswith(name + "-") or name in stem:
            return name
    return re.sub(r"-\d+(?:\.\d+)*(?:[-.].*)?$", "", stem) or stem


def _ports_for_pid(ports: list[dict[str, Any]], pid: str) -> list[str]:
    result: list[str] = []
    for item in ports:
        if pid and str(item.get("pid") or "") == str(pid):
            port = str(item.get("port") or "")
            if port and port not in result:
                result.append(port)
    return result


def _has_active_backup(content: str) -> bool:
    for line in str(content or "").splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if "jar_bak" in stripped or re.search(r"\bcp\b.*\.jar", stripped):
            return True
    return False


def _deployment_apps(values: dict[str, Any]) -> list[dict[str, Any]]:
    service = _script_named(values, "service.sh")
    actions = (service or {}).get("actions") or []
    known = _rc_service_names(values)
    processes = values.get("app_processes") or []
    all_artifacts = values.get("app_artifacts") or []
    artifacts = [
        item for item in all_artifacts if "/apps/" in str(item.get("path") or "")
    ] or all_artifacts
    artifact_map = {str(item.get("path") or ""): item for item in artifacts}
    ports = values.get("ports") or []
    source_dirs = [str(item) for item in values.get("source_dirs") or []]
    apps: list[dict[str, Any]] = []
    seen: set[str] = set()

    def add(jar: str, proc: dict[str, Any] | None = None) -> None:
        if not jar or jar in seen:
            return
        base = jar.rsplit("/", 1)[-1]
        if "agent" in base.lower():
            return
        if known and not any(name in base for name in known):
            return
        name = _app_name_for_jar(jar, known)
        artifact = artifact_map.get(jar) or {}
        pid = str((proc or {}).get("pid") or "")
        source = next(
            (
                item
                for item in source_dirs
                if item.rstrip("/").rsplit("/", 1)[-1] == name
            ),
            "",
        )
        log = ""
        content = str((service or {}).get("content") or "")
        if service and ("logs/${server}.log" in content or "logs/$server.log" in content):
            log = f"{_script_dir(service)}/logs/{name}.log"
        apps.append(
            {
                "name": name,
                "jar": jar,
                "cwd": (proc or {}).get("cwd") or jar.rsplit("/", 1)[0],
                "ports": _ports_for_pid(ports, pid),
                "pid": pid,
                "user": (proc or {}).get("user") or "",
                "cmd": (proc or {}).get("cmd") or "",
                "modified": artifact.get("modified") or "",
                "size": artifact.get("size") or "",
                "log": log,
                "start": f"./service.sh restart {name}"
                if service and "restart" in actions
                else "",
                "deploy": f"./service.sh deploy {name}"
                if service and "deploy" in actions and source
                else "",
                "source": source,
            }
        )
        seen.add(jar)

    for proc in processes:
        add(_jar_from_cmd(str(proc.get("cmd") or "")), proc)
    for artifact in artifacts:
        add(str(artifact.get("path") or ""))
    return apps


def _static_sites(values: dict[str, Any]) -> list[dict[str, Any]]:
    service = _script_named(values, "service.sh")
    actions = (service or {}).get("actions") or []
    html = _script_named(values, "html.sh")
    rows: list[dict[str, Any]] = []
    seen: set[str] = set()
    for site in values.get("nginx_sites") or []:
        listens = "、".join(site.get("listen") or [])
        roots: list[str] = []
        for location in site.get("locations") or []:
            for key in ("root", "alias"):
                root = str(location.get(key) or "")
                if root.startswith("/") and any(
                    token in root for token in ("/www/", "/html/", "/dist/", "/web/", "/static/")
                ):
                    roots.append(root)
        for root in site.get("roots") or []:
            root = str(root)
            if root.startswith("/") and any(
                token in root for token in ("/www/", "/html/", "/dist/", "/web/", "/static/")
            ):
                roots.append(root)
        for root in roots:
            if root in seen:
                continue
            seen.add(root)
            name = root.rstrip("/").rsplit("/", 1)[-1]
            rows.append(
                {
                    "name": name,
                    "root": root,
                    "ports": listens,
                    "update": f"./html.sh {name}" if html else "",
                    "sync": "./service.sh sync-www"
                    if service and "sync-www" in actions
                    else "",
                    "file": site.get("file") or "",
                }
            )
    return rows


def _render_update_steps(
    values: dict[str, Any],
    apps: list[dict[str, Any]],
    statics: list[dict[str, Any]],
) -> str:
    service = _script_named(values, "service.sh")
    backup = _script_named(values, "backup.sh")
    actions = (service or {}).get("actions") or []
    base = _script_dir(service) or _script_dir(backup)
    backup_dir = str((backup or {}).get("backup_dir") or "")
    if not backup_dir.startswith("/"):
        backup_dir = f"{base}/backup" if base else "/home/backup"
    sites = values.get("nginx_sites") or []
    site_files: list[str] = []
    for site in sites:
        path = str(site.get("file") or "")
        if path and path not in site_files:
            site_files.append(path)
    parts: list[str] = []
    preamble: list[str] = []
    if base:
        preamble.append(f"cd {base}")
    if backup:
        scope = "、".join(backup.get("backup_dirs") or []) or "脚本声明的数据目录"
        preamble.append(f"./{backup.get('name')}   # 备份 {scope}")
    if preamble:
        parts.append("```bash\n" + "\n".join(preamble) + "\n```\n")
    backups: list[str] = [f"mkdir -p {backup_dir}"]
    for app in apps:
        jar = str(app.get("jar") or "")
        if jar:
            backups.append(
                f"cp -a {jar} {backup_dir}/{jar.rsplit('/', 1)[-1]}.$(date +%Y%m%d%H%M)"
            )
    for site in statics:
        root = str(site.get("root") or "").rstrip("/")
        parent, _, name = root.rpartition("/")
        if parent and name:
            backups.append(
                f"tar -czf {backup_dir}/{name}-www-$(date +%Y%m%d%H%M).tar.gz "
                f"-C {parent} {name}"
            )
    for path in site_files:
        backups.append(f"cp -a {path} {path}.bak.$(date +%Y%m%d%H%M)")
    if backups:
        parts.append("**1. 备份**\n\n```bash\n" + "\n".join(backups) + "\n```\n")
    service_content = str((service or {}).get("content") or "")
    if service and "deploy" in actions and not _has_active_backup(service_content):
        parts.append(
            "> 注意：`service.sh` 的自动备份行当前是注释状态，"
            "执行 `deploy` 前请先完成上面的手工备份。\n"
        )
    backend: list[str] = []
    for app in apps:
        if app.get("deploy"):
            backend.append(f"# {app['name']}")
            backend.append(str(app["deploy"]))
        elif app.get("start"):
            backend.append(f"# {app['name']}：未发现源码目录，替换 jar 后重启")
            backend.append(f"# 将新包上传到 {app['jar']} 后执行")
            backend.append(str(app["start"]))
    if service and "sync-jar" in actions:
        backend.append(
            "# 按脚本内容同步 jar/配置到远端并重启；执行前先核对脚本里写死的目标文件"
        )
        backend.append("./service.sh sync-jar")
    if backend:
        parts.append("**2. 后端更新**\n\n```bash\n" + "\n".join(backend) + "\n```\n")
    frontend: list[str] = []
    for site in statics:
        if site.get("update"):
            frontend.append(str(site["update"]))
    if service and "sync-www" in actions and frontend:
        frontend.append("./service.sh sync-www")
    if frontend:
        parts.append("**3. 前端更新**\n\n```bash\n" + "\n".join(frontend) + "\n```\n")
    if site_files:
        nginx_lines: list[str] = []
        for path in site_files[:3]:
            nginx_lines.append(f"# 修改 {path}")
            nginx_lines.append(f"vi {path}")
        nginx_lines.append("nginx -t && nginx -s reload")
        parts.append("**4. Nginx 配置更新**\n\n```bash\n" + "\n".join(nginx_lines) + "\n```\n")
    verify: list[str] = []
    checked: set[str] = set()
    for site in sites:
        for port in site.get("listen") or []:
            port = str(port).split()[0]
            if port and port not in checked:
                checked.add(port)
                verify.append(f"curl -sI http://127.0.0.1:{port}/ | head -n 1")
    for app in apps:
        if app.get("log"):
            verify.append(f"tail -n 100 {app['log']}")
        if app.get("start"):
            verify.append(f"ps -ef | grep {app['name']} | grep -v grep")
    if verify:
        parts.append("**5. 更新后验证**\n\n```bash\n" + "\n".join(verify) + "\n```\n")
    rollback: list[str] = []
    for app in apps:
        jar = str(app.get("jar") or "")
        if jar:
            rollback.append(
                f"cp -a {backup_dir}/{jar.rsplit('/', 1)[-1]}.* {jar}"
            )
            if app.get("start"):
                rollback.append(str(app["start"]))
    for path in site_files[:3]:
        rollback.append(f"cp -a {path}.bak.* {path}")
    if site_files:
        rollback.append("nginx -t && nginx -s reload")
    if rollback:
        parts.append("**6. 回滚**\n\n```bash\n" + "\n".join(rollback) + "\n```\n")
    if not parts:
        return "> 未发现可生成更新步骤的脚本或配置。\n"
    parts.append(
        "> 以上命令由采集到的脚本与配置生成，未执行验证；执行前请确认影响面。\n"
    )
    return "\n".join(parts)


def _render_deploy_scripts(values: dict[str, Any]) -> str:
    apps = _deployment_apps(values)
    statics = _static_sites(values)
    scripts = values.get("startup_scripts") or []
    rc_local = values.get("rc_local") or []
    custom_units = values.get("custom_units") or []
    ports = values.get("ports") or []
    compose = values.get("compose_services") or []
    parts: list[str] = []
    if apps:
        parts.append(
            "### 应用与目录\n\n"
            + _table(
                ["应用", "产物 / 目录", "启动 / 重启", "监听端口", "日志"],
                [
                    [
                        item.get("name"),
                        item.get("jar"),
                        item.get("start") or "—",
                        "、".join(item.get("ports") or []) or "—",
                        item.get("log") or "—",
                    ]
                    for item in apps
                ],
            )
            + "\n"
        )
    if statics:
        parts.append(
            "### 前端站点与目录\n\n"
            + _table(
                ["站点", "目录", "构建 / 发布", "同步"],
                [
                    [
                        item.get("name"),
                        item.get("root"),
                        item.get("update") or "—",
                        item.get("sync") or "—",
                    ]
                    for item in statics
                ],
            )
            + "\n"
        )
    if scripts:
        purpose = {
            "service.sh": "服务启停、构建部署、同步",
            "html.sh": "前端构建与静态文件发布",
            "backup.sh": "数据备份与保留",
            "monitor.sh": "进程守护 / 自动重启",
            "setup.sh": "系统初始化",
        }
        parts.append(
            "### 启动与更新脚本\n\n"
            + _table(
                ["脚本", "用途", "可用动作"],
                [
                    [
                        item.get("path"),
                        purpose.get(str(item.get("name")), "启动 / 部署脚本"),
                        "、".join(item.get("actions") or []) or "—",
                    ]
                    for item in scripts[:12]
                ],
            )
            + "\n"
        )
    if rc_local:
        parts.append(
            "### 开机自启\n\n```bash\n" + "\n".join(rc_local[:20]) + "\n```\n"
        )
    parts.append("### 更新发布步骤\n\n" + _render_update_steps(values, apps, statics) + "\n")
    app_units = [
        item
        for item in custom_units
        if str(item.get("exec") or "").startswith(("/home", "/opt", "/data", "/srv", "/app"))
    ]
    if app_units:
        parts.append(
            "### 自定义 systemd 单元\n\n"
            + _table(
                ["单元", "ExecStart", "工作目录", "说明"],
                [
                    [
                        item.get("unit"),
                        item.get("exec"),
                        item.get("workdir") or "—",
                        item.get("description") or "—",
                    ]
                    for item in app_units[:10]
                ],
            )
            + "\n"
        )
    if compose:
        parts.append(
            "### 容器编排\n\n"
            + _table(
                ["服务", "镜像", "端口", "文件"],
                [
                    [
                        item.get("name"),
                        item.get("image") or "—",
                        "、".join(item.get("ports") or []) or "—",
                        item.get("file") or "—",
                    ]
                    for item in compose[:20]
                ],
            )
            + "\n"
        )
    processes = values.get("app_processes") or []
    if processes:
        parts.append(
            "### 应用进程\n\n"
            + _table(
                ["PID", "用户", "工作目录", "命令"],
                [
                    [
                        item.get("pid"),
                        item.get("user") or "—",
                        item.get("cwd") or "—",
                        _cell(item.get("cmd"), 160),
                    ]
                    for item in processes[:12]
                ],
            )
            + "\n"
        )
    originals = [
        item
        for item in scripts
        if item.get("name") in {"service.sh", "html.sh", "backup.sh", "monitor.sh"}
    ]
    if originals:
        parts.append("### 脚本原文\n")
        for item in originals[:3]:
            content = str(item.get("content") or "").strip()
            parts.append(f"#### `{_cell(item.get('path'), 200)}`\n\n" + _code_block(content, "bash"))
    parts.append(
        "\n> 部署信息来自进程、脚本与配置文件原文；明文口令已脱敏。"
        "未执行构建或发布，更新前请确认路径与备份。\n"
    )
    return "\n".join(parts)


def _render_nginx(values: dict[str, Any]) -> str:
    options = values.get("nginx_options") or {}
    files = values.get("nginx_files") or []
    sites = values.get("nginx_sites") or []
    upstreams = values.get("nginx_upstreams") or []
    configs = values.get("nginx_configs") or []
    t_files = values.get("nginx_t_files") or []
    if not (options or files or sites or configs or upstreams):
        return (
            "> 未发现 Nginx 安装或站点配置（可能未安装，或当前用户无读取权限）。\n"
        )
    parts: list[str] = []
    if sites:
        parts.append(
            "### 站点\n\n"
            + _table(
                ["端口", "域名", "根目录 / 别名", "转发目标", "配置文件"],
                [
                    [
                        "、".join(item.get("listen") or []) or "—",
                        "、".join(item.get("server_names") or []) or "默认站点",
                        "、".join(
                            _unique_values(
                                [
                                    location.get("root") or ""
                                    for location in item.get("locations") or []
                                ]
                                + [
                                    location.get("alias") or ""
                                    for location in item.get("locations") or []
                                ]
                                + (item.get("roots") or [])
                            )
                        )
                        or "—",
                        "、".join(
                            _unique_values(
                                [
                                    location.get("proxy_pass") or ""
                                    for location in item.get("locations") or []
                                ]
                                + (item.get("proxies") or [])
                            )
                        )
                        or "—",
                        item.get("file") or "—",
                    ]
                    for item in sites
                ],
            )
            + "\n"
        )
        route_rows: list[list[Any]] = []
        for item in sites:
            port = "、".join(item.get("listen") or []) or "—"
            for location in item.get("locations") or []:
                route_rows.append(
                    [
                        port,
                        location.get("match") or "—",
                        location.get("root") or location.get("alias") or "—",
                        location.get("proxy_pass") or "—",
                    ]
                )
        if route_rows:
            parts.append(
                "### 路由明细\n\n"
                + _table(["端口", "location", "根目录 / 别名", "反向代理"], route_rows)
                + "\n"
            )
    if upstreams:
        parts.append(
            "### 上游\n\n"
            + _table(
                ["名称", "节点", "配置文件"],
                [
                    [
                        item.get("name"),
                        "、".join(item.get("servers") or []) or "—",
                        item.get("file") or "—",
                    ]
                    for item in upstreams
                ],
            )
            + "\n"
        )
    active_certs = {
        str(cert)
        for site in sites
        for cert in (site.get("ssl_certificates") or [])
    }
    cert_rows = _cert_rows(
        {
            "certs": [
                item
                for item in (values.get("certs") or [])
                if str(item.get("path") or "") in active_certs
            ]
        }
    )
    if cert_rows:
        parts.append(
            "### 证书\n\n"
            + _table(["域名 / 主体", "证书路径", "到期时间", "剩余"], cert_rows)
            + "\n"
        )
    if options or t_files:
        rows: list[list[Any]] = [[key, value] for key, value in options.items()]
        if t_files:
            rows.append(["实际加载配置文件", f"{len(t_files)} 个"])
        parts.append("### 运行参数\n\n" + _table(["配置项", "值"], rows) + "\n")
    relevant_files: list[str] = []
    for site in sites:
        path = str(site.get("file") or "")
        if path and path not in relevant_files:
            relevant_files.append(path)
    for item in upstreams:
        path = str(item.get("file") or "")
        if path and path not in relevant_files:
            relevant_files.append(path)
    config_map = {str(item.get("path") or ""): item for item in configs}
    shown = [config_map[path] for path in relevant_files if path in config_map]
    if shown:
        parts.append(f"### 配置文件（{len(shown)} 个）\n")
        for item in shown[:3]:
            content = str(item.get("content") or "").strip()
            parts.append(
                f"#### `{_cell(item.get('path'), 200)}`\n\n" + _code_block(content, "nginx")
            )
    elif files:
        parts.append(
            "### 配置文件\n\n"
            + "\n".join(f"- `{_cell(item, 200)}`" for item in files)
            + "\n"
        )
    parts.append(
        "\n> 按 server / location / upstream 解析；注释掉的配置不计入，未做连通性验证。\n"
    )
    return "\n".join(parts)


def _cert_rows(values: dict[str, Any]) -> list[list[str]]:
    rows: list[list[str]] = []
    now = _now()
    for item in values.get("certs") or []:
        subject = str(item.get("subject") or "")
        match = re.search(r"CN\s*=\s*([^,/]+)", subject)
        name = match.group(1).strip() if match else subject
        not_after = str(item.get("not_after") or "")
        days = "—"
        try:
            expires = parsedate_to_datetime(not_after)
            days = f"{(expires - now).days} 天"
        except (TypeError, ValueError):
            pass
        rows.append([name or "—", item.get("path") or "—", not_after or "—", days])
    return rows


def _render_dependencies(values: dict[str, Any]) -> str:
    services = values.get("compose_services") or []
    env_rows = values.get("container_env") or []
    parts: list[str] = []
    if services:
        parts.append(
            "### 编排服务\n\n"
            + _table(
                ["服务", "镜像", "端口", "依赖", "卷"],
                [
                    [
                        item.get("name"),
                        item.get("image") or "—",
                        "、".join(item.get("ports") or []) or "—",
                        "、".join(item.get("depends_on") or []) or "—",
                        "、".join(item.get("volumes") or []) or "—",
                    ]
                    for item in services
                ],
            )
            + "\n"
        )
    if env_rows:
        parts.append(
            "### 连接配置\n\n"
            + _table(
                ["容器", "变量", "值"],
                [
                    [item.get("container") or "—", item.get("key"), item.get("value") or "—"]
                    for item in env_rows
                ],
            )
            + "\n"
        )
    if not parts:
        return "> 未发现容器编排文件或依赖类环境变量。\n"
    parts.append("\n> 依赖来自 compose 声明与容器环境变量，明文口令已脱敏；未做连通性验证。\n")
    return "\n".join(parts)


def _render_health(values: dict[str, Any]) -> str:
    memory = values.get("memory") or {}
    swap = values.get("swap") or []
    top_cpu = values.get("top_cpu") or []
    top_mem = values.get("top_mem") or []
    file_nr = values.get("file_nr") or {}
    oom = values.get("oom_kills") or []
    parts: list[str] = []
    if memory:
        parts.append(
            _table(
                ["内存", "数值"],
                [
                    ["总量", f"{float(memory.get('mem_total_mb') or 0):.0f} MB"],
                    ["已用", f"{float(memory.get('mem_used_mb') or 0):.0f} MB"],
                    ["可用", f"{float(memory.get('mem_available_mb') or 0):.0f} MB"],
                    [
                        "Swap 已用 / 总量",
                        f"{float(memory.get('swap_used_mb') or 0):.0f} / "
                        f"{float(memory.get('swap_total_mb') or 0):.0f} MB",
                    ],
                ],
            )
            + "\n"
        )
    if top_cpu:
        parts.append(
            "### CPU 占用前几名\n\n"
            + _table(
                ["进程", "CPU %", "内存 %"],
                [[item.get("name"), item.get("cpu"), item.get("mem")] for item in top_cpu],
            )
            + "\n"
        )
    if top_mem:
        parts.append(
            "### 内存占用前几名\n\n"
            + _table(
                ["进程", "CPU %", "内存 %"],
                [[item.get("name"), item.get("cpu"), item.get("mem")] for item in top_mem],
            )
            + "\n"
        )
    if file_nr:
        parts.append(
            f"**文件句柄：** 已用 {file_nr.get('used')} / 上限 {file_nr.get('max')}\n"
        )
    if swap and len(swap) > 1:
        parts.append(
            "### Swap 设备\n\n" + "\n".join(f"- `{_cell(line, 160)}`" for line in swap[1:]) + "\n"
        )
    if oom:
        parts.append(
            "### 近期 OOM\n\n" + "\n".join(f"- `{_cell(line, 160)}`" for line in oom) + "\n"
        )
    if not parts:
        return "> 尚未采集到资源明细。\n"
    return "\n".join(parts)


def _render_runbook(values: dict[str, Any]) -> str:
    service = _script_named(values, "service.sh")
    actions = (service or {}).get("actions") or []
    apps = _deployment_apps(values)
    sites = values.get("nginx_sites") or []
    units = values.get("custom_units") or []
    parts: list[str] = []
    if service and apps:
        lines: list[str] = []
        for app in apps[:8]:
            name = str(app.get("name") or "")
            if not name:
                continue
            commands = []
            if "restart" in actions:
                commands.append(f"`./service.sh restart {name}`")
            if "logs" in actions:
                commands.append(f"`./service.sh logs {name}`")
            if commands:
                lines.append(f"- {name}：" + " / ".join(commands))
        if lines:
            parts.append("### 应用启停\n\n" + "\n".join(lines) + "\n")
        if "sync-jar" in actions:
            parts.append("- 同步到远端：`./service.sh sync-jar`\n")
    if sites:
        ports = _unique_values(
            [
                str(port).split()[0]
                for site in sites
                for port in (site.get("listen") or [])
            ]
        )
        lines = ["- `nginx -t` 校验配置；`nginx -s reload` 平滑重载。"]
        for port in ports[:6]:
            lines.append(f"- `curl -sI http://127.0.0.1:{port}/ | head -n 1`")
        parts.append("### 入口自检\n\n" + "\n".join(lines) + "\n")
    if not service and units:
        app_units = [
            item
            for item in units
            if str(item.get("exec") or "").startswith(("/home", "/opt", "/data", "/srv", "/app"))
        ]
        if app_units:
            parts.append(
                "### 系统服务\n\n"
                + "\n".join(
                    f"- `{_cell(item.get('unit'), 100)}`：`systemctl restart {_cell(item.get('unit'), 100)}`"
                    for item in app_units[:8]
                )
                + "\n"
            )
    if not parts:
        return "> 尚未采集到可用于值班的服务与启动脚本。\n"
    parts.append("\n> 以上命令按采集到的启动脚本、站点与进程生成，仅作参考；执行前确认影响面。\n")
    return "\n".join(parts)


def render_server_page(server_id: str, category: str, facts: list[Any]) -> str:
    title = CATEGORY_TITLES.get(category, category)
    return _header(server_id, title, facts) + "\n" + render_category_body(category, facts)


def render_category_body(category: str, facts: list[Any]) -> str:
    if not facts:
        return _empty()
    values = _fact_map(facts)
    parts: list[str] = []

    if category == "identity":
        rows = [
            ["主机名", values.get("hostname") or "—"],
            ["操作系统", values.get("os.name")],
            ["系统版本", values.get("os.version")],
            ["内核", values.get("kernel")],
            ["架构", values.get("arch")],
            ["CPU", values.get("cpu.model") or "—"],
            ["CPU 核数", values.get("cpu.cores") or "—"],
            ["内存总量", values.get("memory.total") or "—"],
            ["虚拟化 / 机型", " · ".join(
                item for item in (values.get("virt"), values.get("product")) if item
            ) or "—"],
            ["运行时长", values.get("uptime")],
        ]
        parts.append(_table(["字段", "值"], rows))
    elif category == "services":
        failed = values.get("failed") or []
        running = values.get("running") or []
        ports = values.get("ports") or []
        parts.append(
            f"**失败服务数：{len(failed)}**；运行中服务数：{len(running)}；监听端口数：{len(ports)}\n"
        )
        if failed:
            parts.append("### 失败服务\n\n" + "\n".join(f"- `{_cell(item, 200)}`" for item in failed))
        if running:
            parts.append(
                "### 运行中服务（最多 50 条）\n\n"
                + "\n".join(f"- `{_cell(item, 200)}`" for item in running[:50])
            )
        if ports:
            parts.append(
                "### 监听端口\n\n"
                + _table(
                    ["协议", "状态", "地址", "端口", "进程"],
                    [
                        [
                            item.get("proto"),
                            item.get("state"),
                            item.get("address"),
                            item.get("port"),
                            item.get("process") or "—",
                        ]
                        for item in ports[:100]
                    ],
                )
                + "\n> 非 root 执行时未授权进程的归属显示为“—”。\n"
            )
    elif category == "network":
        interfaces = values.get("interfaces") or []
        if interfaces:
            parts.append(
                "### 网卡\n\n"
                + _table(
                    ["接口", "地址"],
                    [[item.get("name"), item.get("addresses")] for item in interfaces],
                )
            )
        routes = values.get("routes") or []
        if routes:
            parts.append("### 路由\n\n" + "\n".join(f"- `{_cell(item, 200)}`" for item in routes))
        dns = values.get("dns") or []
        if dns:
            parts.append("### DNS\n\n" + "\n".join(f"- `{_cell(item, 200)}`" for item in dns))
        parts.append(
            "\n> 监听 0.0.0.0 不等于互联网可达；没有外部连通验证时不推断公网暴露。\n"
        )
    elif category == "storage":
        disks = values.get("disks") or []
        if disks:
            parts.append(
                "### 磁盘\n\n"
                + _table(
                    ["文件系统", "容量", "已用", "可用", "使用率", "挂载点"],
                    [
                        [
                            item.get("filesystem"),
                            item.get("size"),
                            item.get("used"),
                            item.get("available"),
                            item.get("use_percent"),
                            item.get("mount"),
                        ]
                        for item in disks
                    ],
                )
            )
            risky = [item for item in disks if _percent(item.get("use_percent")) >= 85]
            if risky:
                parts.append(
                    "### 容量风险\n\n"
                    + "\n".join(
                        f"- `{_cell(item.get('mount'), 120)}` 使用率 {item.get('use_percent')}"
                        for item in risky
                    )
                )
        inodes = values.get("inodes") or []
        if inodes:
            parts.append(
                "### inode\n\n"
                + _table(
                    ["文件系统", "总量", "已用", "可用", "使用率", "挂载点"],
                    [
                        [
                            item.get("filesystem"),
                            item.get("size"),
                            item.get("used"),
                            item.get("available"),
                            item.get("use_percent"),
                            item.get("mount"),
                        ]
                        for item in inodes
                    ],
                )
            )
        mounts = values.get("mounts") or []
        if mounts:
            parts.append(
                "### 挂载\n\n"
                + _table(
                    ["目标", "类型", "来源"],
                    [[item.get("target"), item.get("fstype"), item.get("source")] for item in mounts],
                )
            )
        log_size = values.get("log_size") or []
        if log_size:
            parts.append(
                "### 日志占用\n\n"
                + "\n".join(f"- `{_cell(item, 160)}`" for item in log_size)
                + "\n"
            )
    elif category == "deploy":
        # 部署页拆成三章，供手册与旧页面共用
        parts.extend(
            [
                _render_middleware(values),
                _render_deploy_scripts(values),
                _render_nginx(values),
            ]
        )
    elif category == "runtime":
        versions = values.get("versions") or {}
        if versions:
            parts.append(
                "### 运行时版本\n\n"
                + _table(["运行时", "版本"], [[key, value] for key, value in versions.items()])
            )
        timers = values.get("timers") or []
        if timers:
            parts.append("### systemd 定时器\n\n" + "\n".join(f"- `{_cell(item, 200)}`" for item in timers[:20]))
        cron = values.get("cron") or []
        cron_d = values.get("cron_d") or []
        if cron:
            parts.append("### crontab\n\n" + "\n".join(f"- `{_cell(item, 200)}`" for item in cron[:20]))
        if cron_d:
            parts.append(
                "### /etc/cron.d\n\n" + "\n".join(f"- `{_cell(item, 120)}`" for item in cron_d)
            )
        time_sync = values.get("time_sync") or {}
        if time_sync:
            parts.append(
                "### 时间同步\n\n"
                + _table(["项", "值"], [[key, value] for key, value in time_sync.items()])
            )
    elif category == "security":
        parts.append(f"**当前用户：** `{_cell(values.get('current_user'), 120)}`\n")
        sshd = values.get("sshd") or {}
        if sshd:
            parts.append(
                "### SSH 配置（只读指令）\n\n"
                + _table(["配置项", "值"], [[key, value] for key, value in sshd.items()])
            )
        users = values.get("login_users") or []
        if users:
            parts.append(
                "### 普通用户\n\n"
                + _table(
                    ["用户", "UID", "Shell"],
                    [[item.get("name"), item.get("uid"), item.get("shell")] for item in users],
                )
            )
        parts.append(f"**sudo 规则数：** {values.get('sudo_rule_count', 0)}")
        risks: list[str] = []
        if str(sshd.get("PermitRootLogin") or "").lower() in {"yes", "prohibit-password"}:
            risks.append("SSH 允许/部分允许 root 登录")
        if str(sshd.get("PasswordAuthentication") or "").lower() == "yes":
            risks.append("SSH 开启密码认证")
        if risks:
            parts.append("### 需要关注\n\n" + "\n".join(f"- {item}" for item in risks))
        firewall = values.get("firewall") or []
        if firewall:
            parts.append(
                "### 防火墙\n\n"
                + "\n".join(f"- `{_cell(item, 200)}`" for item in firewall[:20])
            )
        else:
            parts.append("### 防火墙\n\n> 未读取到 ufw / firewalld / iptables 规则（可能未启用或无权限）。\n")
        login_failed = values.get("login_failed") or []
        if login_failed:
            parts.append(
                "### 最近登录失败\n\n"
                + "\n".join(f"- `{_cell(item, 160)}`" for item in login_failed[:10])
            )
        upgrade = values.get("upgradable_count")
        if upgrade is not None and int(upgrade) >= 0:
            parts.append(f"**待升级软件包：** {int(upgrade)} 个\n")
        if values.get("reboot_required"):
            parts.append("**需要重启：** 是（系统标记 reboot-required）\n")
        parts.append(
            "\n> 这里只展示采集到的事实；没有规则检查结果时，不推断安全等级。\n"
        )
    elif category == "monitoring":
        parts.append(
            "> 监控模块尚未启用或尚未采集。\n"
            "> 没有指标/告警数据时不展示健康结论。\n"
        )
    elif category == "changes":
        uptime_since = values.get("uptime_since")
        if uptime_since:
            parts.append(f"**系统启动时间：** `{_cell(uptime_since, 120)}`\n")
        logins = values.get("recent_logins") or []
        if logins:
            parts.append("### 最近登录\n\n" + "\n".join(f"- `{_cell(item, 200)}`" for item in logins))
        parts.append(
            "\n> 这里只记录已采集的系统时间和登录记录；文件/配置外部变更需依赖变更记录或后续采集差异。\n"
        )
    else:
        parts.append(_table(["字段", "值"], [[key, values[key]] for key in values]))
    return "\n".join(parts) + "\n"


def render_server_handbook(
    server_id: str,
    grouped: dict[str, list[Any]],
    monitoring_md: str = "",
) -> str:
    """把一台服务器的采集事实合并成一份手册：二级标题分章，页面内锚点跳转。"""
    facts = [fact for items in grouped.values() for fact in items]
    latest = _latest(facts)
    observed = _display_time(latest)
    stale = _stale_count(facts, _now())
    suffix = f"；其中 {stale} 项已过期" if stale else ""
    parts = [
        f"# {server_id} · 运维手册\n",
        f"> 最后采集：{observed}{suffix}",
        "> 本页由只读采集器确定性生成，不包含模型推断；明文口令在入档前已脱敏。\n",
    ]
    if not facts:
        # 指标样本独立于事实采集；没有事实时仍保留监控章，避免丢失采样与告警
        body = _strip_page_header(monitoring_md) if monitoring_md.strip() else ""
        parts.append("> 尚无采集事实，这里只展示监控指标。\n")
        parts.append(f"## {HANDBOOK_TITLES['monitoring']}\n")
        parts.append(body or MONITORING_FALLBACK)
        return "\n".join(parts).rstrip() + "\n"
    values = _fact_map(facts)
    for key in HANDBOOK_ORDER:
        parts.append(f"## {HANDBOOK_TITLES[key]}\n")
        if key == "middleware":
            parts.append(_render_middleware(values))
        elif key == "dependencies":
            parts.append(_render_dependencies(values))
        elif key == "deploy":
            parts.append(_render_deploy_scripts(values))
        elif key == "nginx":
            parts.append(_render_nginx(values))
        elif key == "health":
            parts.append(_render_health(values))
        elif key == "runbook":
            parts.append(_render_runbook(values))
        elif key == "monitoring":
            body = _strip_page_header(monitoring_md) if monitoring_md.strip() else ""
            parts.append(body or MONITORING_FALLBACK)
        else:
            parts.append(render_category_body(key, grouped.get(key, [])))
    return "\n".join(parts).rstrip() + "\n"


def render_project_architecture(
    workspace_name: str, servers: list[dict[str, Any]]
) -> str:
    """项目级架构与接入：服务器角色、入口与证书、中间件、依赖、暴露面、定时任务。"""
    parts = [
        f"# {workspace_name} · 架构与接入",
        "",
        "> 由各服务器的采集事实聚合而成，不使用模型推断；未做连通性与流量验证。",
        "",
    ]
    if not servers:
        parts.append("> 项目尚未绑定服务器。\n")
        return "\n".join(parts)

    parts.append("## 服务器与角色\n")
    parts.append(
        _table(
            ["服务器", "角色/环境", "主机名", "系统", "地址"],
            [
                [
                    item["server_id"],
                    item.get("role") or item.get("environment") or "—",
                    item.get("hostname") or "—",
                    item.get("os") or "—",
                    "、".join(item.get("addresses") or []) or "—",
                ]
                for item in servers
            ],
        )
        + "\n"
    )

    site_rows = [
        [
            "、".join(site.get("server_names") or []) or "—",
            item["server_id"],
            "、".join(site.get("listen") or []) or "—",
            "、".join(site.get("targets") or []) or "—",
        ]
        for item in servers
        for site in item.get("nginx_sites") or []
        if site.get("server_names") or site.get("listen")
    ]
    parts.append("## 入口与站点\n")
    if site_rows:
        parts.append(_table(["server_name", "服务器", "监听", "反代 / 根目录"], site_rows) + "\n")
    else:
        parts.append("> 尚未采集到 Nginx 站点。\n")

    cert_rows = [
        [row[0], item["server_id"], row[2], row[3]]
        for item in servers
        for row in _cert_rows({"certs": item.get("certs") or []})
    ]
    if cert_rows:
        parts.append("## 证书\n")
        parts.append(_table(["域名 / 主体", "服务器", "到期时间", "剩余"], cert_rows) + "\n")

    middleware_owners: dict[tuple[str, str], list[str]] = {}
    for item in servers:
        for entry in item.get("middleware") or []:
            key = (str(entry.get("name") or ""), str(entry.get("version") or ""))
            middleware_owners.setdefault(key, []).append(item["server_id"])
        for entry in item.get("containers") or []:
            image = str(entry.get("image") or "")
            if not image:
                continue
            key = (str(entry.get("name") or ""), image)
            middleware_owners.setdefault(key, []).append(item["server_id"])
    parts.append("## 组件与中间件\n")
    if middleware_owners:
        parts.append(
            _table(
                ["组件", "版本 / 镜像", "服务器"],
                [
                    [name, version or "—", "、".join(dict.fromkeys(owners))]
                    for (name, version), owners in sorted(middleware_owners.items())
                ],
            )
            + "\n"
        )
    else:
        parts.append("> 尚未采集到组件清单。\n")

    dep_rows: list[list[str]] = []
    for item in servers:
        for service in item.get("compose_services") or []:
            for dep in service.get("depends_on") or []:
                dep_rows.append(
                    [item["server_id"], f"{service.get('name')}（编排）", f"依赖服务 {dep}"]
                )
        for entry in item.get("container_env") or []:
            dep_rows.append(
                [
                    item["server_id"],
                    f"{entry.get('container') or '—'}（容器环境）",
                    f"{entry.get('key')} = {entry.get('value') or '—'}",
                ]
            )
    parts.append("## 服务依赖\n")
    if dep_rows:
        parts.append(_table(["服务器", "来源", "依赖"], dep_rows[:60]) + "\n")
    else:
        parts.append("> 未发现编排依赖声明或依赖类环境变量。\n")

    expose_rows = [
        [item["server_id"], row.get("port"), row.get("proto"), row.get("process") or "—"]
        for item in servers
        for row in item.get("ports") or []
        if str(row.get("address") or "").startswith("0.0.0.0")
    ]
    parts.append("## 对外监听\n")
    if expose_rows:
        parts.append(
            _table(["服务器", "端口", "协议", "进程"], expose_rows[:80])
            + "\n> 监听 0.0.0.0 表示绑定全部网卡，不等于公网可达；未做外部连通验证。\n"
        )
    else:
        parts.append("> 未采集到绑定 0.0.0.0 的监听端口。\n")

    task_rows = [
        [
            item["server_id"],
            len(item.get("cron") or []),
            len(item.get("timers") or []),
        ]
        for item in servers
    ]
    parts.append("## 定时任务\n")
    if any(row[1] or row[2] for row in task_rows):
        parts.append(_table(["服务器", "crontab 条数", "systemd 定时器"], task_rows) + "\n")
    else:
        parts.append("> 未采集到 crontab 或 systemd 定时器。\n")

    parts.extend(
        [
            "## 阅读约定",
            "",
            "- 架构页是各服务器事实的聚合，逐台下钻请打开对应服务器的运维手册。",
            "- 依赖关系只记录编排声明与容器环境变量，不从端口猜测调用链。",
            "- 明文口令在入档前已脱敏；证书剩余天数按采集时间计算。",
            "",
        ]
    )
    return "\n".join(parts).rstrip() + "\n"


def render_project_overview(workspace_name: str, servers: list[dict[str, Any]]) -> str:
    total = len(servers)
    scanned = sum(1 for item in servers if item.get("fact_count"))
    failed_services = sum(int(item.get("failed_service_count") or 0) for item in servers)
    disk_risks = sum(1 for item in servers if item.get("max_disk_percent", 0) >= 85)
    root_login = sum(1 for item in servers if item.get("root_login"))
    unknown = sum(1 for item in servers if not item.get("fact_count"))
    active_alerts = sum(int(item.get("alert_count") or 0) for item in servers)
    parts = [
        f"# {workspace_name} · 项目概览",
        "",
        f"> 绑定服务器 {total} 台；已采集 {scanned} 台；未采集 {unknown} 台。",
        "> 只展示已采集事实；未启用模块不显示健康结论。",
        "",
    ]
    if total == 0:
        parts.append(
            "> 项目尚未绑定服务器。请先在「资产与连接」中添加服务器成员。\n"
        )
        return "\n".join(parts)
    parts.append(
        _table(
            ["服务器", "角色/环境", "系统", "失败/告警", "最高磁盘", "root 登录"],
            [
                [
                    item["server_id"],
                    item.get("role") or item.get("environment") or "—",
                    item.get("os") or "—",
                    f"{item.get('failed_service_count', 0)} / {item.get('alert_count', 0)}",
                    item.get("max_disk_usage") or "—",
                    "是" if item.get("root_login") else "否/未知",
                ]
                for item in servers
            ],
        )
    )
    parts.extend(
        [
            "",
            "### 汇总",
            "",
            f"- 失败服务总数：{failed_services}",
            f"- 磁盘使用率 ≥85% 的服务器数：{disk_risks}",
            f"- 活动告警总数：{active_alerts}",
            f"- SSH 允许/部分允许 root 登录的服务器数：{root_login}",
            f"- 未采集服务器数：{unknown}",
        ]
    )

    middleware_owners: dict[tuple[str, str], list[str]] = {}
    for item in servers:
        for entry in item.get("middleware") or []:
            key = (str(entry.get("name") or ""), str(entry.get("version") or ""))
            middleware_owners.setdefault(key, []).append(item["server_id"])
    parts.extend(["", "### 中间件", ""])
    if middleware_owners:
        parts.append(
            _table(
                ["中间件", "版本", "服务器"],
                [
                    [name, version or "—", "、".join(dict.fromkeys(owners))]
                    for (name, version), owners in sorted(middleware_owners.items())
                ],
            )
            + "\n"
        )
    else:
        parts.append("> 尚未采集到中间件清单。\n")

    deploy_rows = [
        [
            item["server_id"],
            "、".join(f"`{path}`" for path in item.get("deploy_scripts") or []),
        ]
        for item in servers
        if item.get("deploy_scripts")
    ]
    parts.extend(["### 部署入口", ""])
    if deploy_rows:
        parts.append(_table(["服务器", "脚本 / 编排文件"], deploy_rows) + "\n")
    else:
        parts.append("> 尚未在 /opt、/srv、/root、/home 下发现部署脚本。\n")

    parts.extend(
        [
            "### 采集与阅读约定",
            "",
            "- 服务器手册由只读采集器按实际状态确定性生成，不调用模型，相同输入生成相同内容。",
            "- 每章顶部标注最后采集时间；没有采集到的字段留空，不猜测。",
            "- 监听 0.0.0.0 不等于互联网可达；没有外部连通验证时不推断公网暴露。",
            "- 权限不足或缺少软件记为未知，不当作通过或安全。",
            "- 部署脚本与配置原文入档前已抹掉明文口令；人工备注与采集事实分开保存。",
            "- 需要模型综述时生成「AI 手册」，其内容带证据索引与推断标记，与事实页分开。",
            "",
            "### 数据来源",
            "",
            _table(
                ["章节", "采集来源"],
                [[HANDBOOK_TITLES[key], SECTION_SOURCES[key]] for key in HANDBOOK_ORDER],
            ),
        ]
    )
    return "\n".join(parts) + "\n"


def refresh_server_wiki(repo: Any, workspace_id: str, server_id: str) -> list[Any]:
    facts = repo.list_facts(workspace_id, server_id)
    grouped: dict[str, list[Any]] = {}
    for fact in facts:
        grouped.setdefault(fact.category, []).append(fact)
    from ops_agent.ops.monitoring import render_monitoring_page

    monitoring_md, _ = render_monitoring_page(repo, workspace_id, server_id)
    content = render_server_handbook(server_id, grouped, monitoring_md)
    page, _ = repo.upsert_wiki_page(
        workspace_id=workspace_id,
        scope_type="server",
        scope_id=server_id,
        category="handbook",
        title=f"{server_id} · 运维手册",
        content_md=content,
        content_json={
            "category": "handbook",
            "server_id": server_id,
            "fact_count": len(facts),
            "stale_count": _stale_count(facts, _now()),
            "sections": list(HANDBOOK_ORDER),
        },
        freshness_at=_latest(facts),
    )
    return [page]


def refresh_project_wiki(repo: Any, workspace_id: str, workspace_name: str = "项目") -> Any:
    resources = repo.list_project_resources(workspace_id)
    servers: list[dict[str, Any]] = []
    for resource in resources:
        facts = repo.list_facts(workspace_id, resource.resource_id)
        values: dict[str, Any] = {}
        for fact in facts:
            values[fact.fact_key] = fact.value
        disks = values.get("disks") or []
        max_disk = max((_percent(item.get("use_percent")) for item in disks), default=0.0)
        sshd = values.get("sshd") or {}
        servers.append(
            {
                "server_id": resource.resource_id,
                "role": resource.role,
                "environment": resource.environment,
                "os": values.get("os.name"),
                "uptime": values.get("uptime"),
                "failed_service_count": len(values.get("failed") or []),
                "max_disk_percent": max_disk,
                "max_disk_usage": max(
                    (item.get("use_percent") for item in disks if item.get("use_percent")),
                    key=_percent,
                    default=None,
                ),
                "root_login": str(sshd.get("PermitRootLogin") or "").lower()
                in {"yes", "prohibit-password"},
                "alert_count": repo.count_active_alerts(workspace_id, resource.resource_id),
                "last_observed": _latest(facts).isoformat() if _latest(facts) else None,
                "fact_count": len(facts),
                "middleware": values.get("middleware") or [],
                "deploy_scripts": values.get("deploy_script_paths") or [],
                "nginx_sites": values.get("nginx_sites") or [],
                "hostname": values.get("hostname"),
                "addresses": [
                    address
                    for entry in values.get("interfaces") or []
                    if (address := _first_address(entry.get("addresses")))
                    and not address.startswith("127.")
                ][:2],
                "ports": values.get("ports") or [],
                "certs": values.get("certs") or [],
                "containers": values.get("containers") or [],
                "compose_services": values.get("compose_services") or [],
                "container_env": values.get("container_env") or [],
                "cron": values.get("cron") or [],
                "timers": values.get("timers") or [],
            }
        )
    content = render_project_overview(workspace_name, servers)
    page, _ = repo.upsert_wiki_page(
        workspace_id=workspace_id,
        scope_type="project",
        scope_id=workspace_id,
        category="overview",
        title=f"{workspace_name} · 项目概览",
        content_md=content,
        content_json={
            "server_count": len(servers),
            "scanned_count": sum(1 for item in servers if item["fact_count"]),
            "failed_service_total": sum(item["failed_service_count"] for item in servers),
            "disk_risk_count": sum(1 for item in servers if item["max_disk_percent"] >= 85),
        },
        freshness_at=_now(),
    )
    repo.upsert_wiki_page(
        workspace_id=workspace_id,
        scope_type="project",
        scope_id=workspace_id,
        category="architecture",
        title=f"{workspace_name} · 架构与接入",
        content_md=render_project_architecture(workspace_name, servers),
        content_json={
            "server_count": len(servers),
            "site_count": sum(len(item.get("nginx_sites") or []) for item in servers),
            "exposed_port_count": sum(
                1
                for item in servers
                for row in item.get("ports") or []
                if str(row.get("address") or "").startswith("0.0.0.0")
            ),
        },
        freshness_at=_now(),
    )
    return page
