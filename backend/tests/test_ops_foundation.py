"""P0 运维底座：项目范围、任务、观测、Wiki 投影与采集解析。"""

from __future__ import annotations

import base64
from datetime import datetime, timezone

from sqlalchemy import create_engine

from core.db import init_db, make_session_factory
from ops_agent.config import Settings
from ops_agent.ops.collectors import (
    CollectorResult,
    Fact,
    _nginx_sites,
    _nginx_upstreams,
    _parse,
    collect_server,
)
from ops_agent.ops.jobs import enqueue_scan, process_next_ops_job
from ops_agent.ops.observations import ingest_scan
from ops_agent.ops.scope import resolve_server_scope
from ops_agent.ops.wiki import (
    _render_deploy_scripts,
    _render_nginx,
    refresh_project_wiki,
    refresh_server_wiki,
    render_category_body,
)
from ops_agent.repo import SqlRepository


def _repo() -> SqlRepository:
    engine = create_engine("sqlite:///:memory:")
    init_db(engine)
    return SqlRepository(make_session_factory(engine))


def _settings() -> Settings:
    return Settings(target_hosts=("web-1", "db-1"))


def _collector_results() -> list[CollectorResult]:
    now = datetime.now(timezone.utc)
    return [
        CollectorResult(
            "identity",
            "success",
            [
                Fact("identity", "os.name", "Ubuntu 24.04"),
                Fact("identity", "kernel", "6.8.0"),
                Fact("identity", "arch", "x86_64"),
                Fact("identity", "uptime", "up 3 days"),
            ],
            "identity evidence",
            coverage={"observed_at": now.isoformat()},
        ),
        CollectorResult(
            "services",
            "success",
            [
                Fact("services", "running", ["nginx.service", "sshd.service"]),
                Fact("services", "failed", ["old.service"]),
                Fact("services", "failed_count", 1),
            ],
            "services evidence",
        ),
        CollectorResult(
            "ports",
            "success",
            [
                Fact(
                    "services",
                    "ports",
                    [{"proto": "tcp", "state": "LISTEN", "address": "0.0.0.0", "port": "22"}],
                )
            ],
            "ports evidence",
        ),
        CollectorResult(
            "storage",
            "success",
            [
                Fact(
                    "storage",
                    "disks",
                    [
                        {
                            "filesystem": "/dev/sda1",
                            "size": "100G",
                            "used": "90G",
                            "available": "10G",
                            "use_percent": "90%",
                            "mount": "/",
                        }
                    ],
                )
            ],
            "storage evidence",
        ),
        CollectorResult(
            "security",
            "success",
            [
                Fact("security", "sshd", {"PermitRootLogin": "yes"}),
                Fact("security", "sudo_rule_count", 1),
            ],
            "security evidence",
        ),
    ]


def test_project_scope_intersects_global_and_project() -> None:
    repo = _repo()
    repo.add_project_resource("ws-1", "web-1")
    assert resolve_server_scope(repo, _settings(), workspace_id="ws-1") == ["web-1"]
    assert resolve_server_scope(repo, _settings(), workspace_id="ws-2") == []
    repo.remove_project_resource("ws-1", "web-1")
    assert resolve_server_scope(repo, _settings(), workspace_id="ws-1") == []


def test_ingest_and_wiki_are_deterministic_facts() -> None:
    repo = _repo()
    repo.add_project_resource("ws-1", "web-1")
    batch_id = ingest_scan(
        repo,
        workspace_id="ws-1",
        server_id="web-1",
        results=_collector_results(),
        mode="quick",
    )
    assert repo.get_ops_job("missing") is None
    facts = repo.list_facts("ws-1", "web-1")
    assert {fact.fact_key for fact in facts} >= {"os.name", "failed_count", "disks"}
    pages = refresh_server_wiki(repo, "ws-1", "web-1")
    assert len(pages) == 1
    handbook = repo.get_wiki_page("ws-1", "server", "web-1", "handbook")
    assert handbook is not None
    assert handbook.title == "web-1 · 运维手册"
    assert "## 中间件" in handbook.content_md
    assert "## 部署与更新" in handbook.content_md
    assert "## 站点与入口" in handbook.content_md
    assert "## 服务与端口" in handbook.content_md
    assert "失败服务数：1" in handbook.content_md
    assert "old.service" in handbook.content_md
    assert "模型推断" in handbook.content_md
    assert "## 服务依赖" in handbook.content_md
    assert "## 资源与进程" in handbook.content_md
    assert "## 值班手册" in handbook.content_md
    overview = refresh_project_wiki(repo, "ws-1", "演示项目")
    assert "绑定服务器 1 台" in overview.content_md
    assert "### 中间件" in overview.content_md
    assert "### 采集与阅读约定" in overview.content_md
    architecture = repo.get_wiki_page("ws-1", "project", "ws-1", "architecture")
    assert architecture is not None
    assert "## 服务器与角色" in architecture.content_md
    assert "## 入口与站点" in architecture.content_md
    assert "## 对外监听" in architecture.content_md
    events = repo.list_pending_ops_events()
    assert any(event.event_type == "observation.batch_committed" for event in events)
    assert repo.get_evidence(facts[0].evidence_id) is not None
    assert batch_id


def test_job_claim_and_scan_processing(monkeypatch) -> None:
    repo = _repo()
    repo.add_project_resource("ws-1", "web-1")
    job = enqueue_scan(repo, workspace_id="ws-1", server_ids=["web-1"], mode="quick")
    assert job.status == "queued"
    claimed = repo.claim_next_ops_job()
    assert claimed is not None and claimed.id == job.id

    class FakeSettingsService:
        def resolve_operational_settings(self, base):
            return base

    monkeypatch.setattr(
        "ops_agent.ops.jobs.collect_server",
        lambda settings, server_id, mode="quick": _collector_results(),
    )
    # 已经 claim 的任务不由 process_next 再次认领；先放回 queued 验证完整链路。
    repo.update_ops_job(job.id, status="queued")
    assert process_next_ops_job(
        repo,
        settings=_settings(),
        settings_service=FakeSettingsService(),
    )
    finished = repo.get_ops_job(job.id)
    assert finished.status == "succeeded"
    assert finished.result["planned"] == 1
    assert repo.get_wiki_page("ws-1", "project", "ws-1", "overview") is not None


def test_collector_parsing_with_mock_remote(monkeypatch) -> None:
    output = {
        "identity": (
            "__OPS_OS__\nPRETTY_NAME=\"Ubuntu 24.04\"\nVERSION_ID=\"24.04\"\n"
            "__OPS_UNAME__\nLinux 6.8.0 x86_64\n__OPS_UPTIME__\nup 2 days\n"
        ),
        "services": (
            "__OPS_RUNNING__\nnginx.service loaded active running nginx\n"
            "__OPS_FAILED__\nbroken.service loaded failed failed broken\n"
        ),
        "ports": "__OPS_PORTS__\ntcp LISTEN 0 128 0.0.0.0:22 0.0.0.0:*\n",
        "network": (
            "__OPS_ADDR__\neth0 UP 10.0.0.2/24\n__OPS_ROUTE__\ndefault via 10.0.0.1\n"
            "__OPS_DNS__\nnameserver 1.1.1.1\n"
        ),
        "storage": (
            "__OPS_DF__\nFilesystem Size Used Avail Use% Mounted on\n"
            "/dev/sda1 100G 20G 80G 20% /\n"
            "__OPS_INODE__\nFilesystem Inodes IUsed IFree IUse% Mounted on\n"
            "/dev/sda1 1000 100 900 10% /\n"
            "__OPS_MOUNT__\n/ ext4 /dev/sda1\n"
        ),
        "security": (
            "__OPS_USER__\nuid=0(root)\n__OPS_USERS__\nubuntu:1000:/bin/bash\n"
            "__OPS_SSHD__\nPermitRootLogin no\nPasswordAuthentication no\n"
            "__OPS_SUDO__\nroot ALL=(ALL:ALL) ALL\n"
        ),
        "deploy": (
            "__OPS_BIN__\nnginx\t/usr/sbin/nginx\nredis-server\t/usr/bin/redis-server\n"
            "__OPS_VER__\nnginx\tnginx version: nginx/1.24.0\n"
            "__OPS_UNIT__\nnginx.service\t/usr/sbin/nginx\t/var/lib/nginx\n"
            "__OPS_PROC__\n/usr/sbin/nginx -g daemon on\n"
            "__OPS_NGX__\n--prefix=/etc/nginx\n--conf-path=/etc/nginx/nginx.conf\n"
            "/etc/nginx/conf.d/default.conf\n"
            "__OPS_CONTAINERS__\n"
            "cache\tredis:7\tUp 2 days (healthy)\t0.0.0.0:6379->6379/tcp\n"
            "__OPS_CONTAINER_ENV__\n###cache\nREDIS_URL=redis://:secret@127.0.0.1:6379/0\n"
            "__OPS_CERTS__\n/etc/ssl/example.pem\tCN = example.com\tJun  1 12:00:00 2030 GMT\n"
        ),
        "health": (
            "__OPS_FREE__\n"
            "              total        used        free      shared  buff/cache   available\n"
            "Mem:           7935        1134        4632          32        2168        6504\n"
            "Swap:          2047           0        2047\n"
            "__OPS_TOP_CPU__\n%CPU %MEM COMMAND\n12.3  1.2 nginx\n"
            "__OPS_FD__\n1234\t0\t9223372036854775807\n"
            "__OPS_REBOOT__\n/var/run/reboot-required\n"
            "__OPS_UPGRADES__\n17\n"
        ),
    }
    calls: list[str] = []

    def fake_run_remote(target, alias, command, **kwargs):
        calls.append(alias)
        markers = (
            ("__OPS_OS__", "identity"),
            ("__OPS_RUNNING__", "services"),
            ("__OPS_PORTS__", "ports"),
            ("__OPS_ADDR__", "network"),
            ("__OPS_DF__", "storage"),
            ("__OPS_USER__", "security"),
            ("__OPS_BIN__", "deploy"),
            ("__OPS_FREE__", "health"),
        )
        for marker, key in markers:
            if marker in command:
                return output[key]
        return ""

    monkeypatch.setattr("ops_agent.ops.collectors.run_remote", fake_run_remote)
    results = collect_server(_settings(), "web-1", mode="quick")
    assert len(results) == 8
    by_id = {item.collector_id: item for item in results}
    assert by_id["identity"].status == "success"
    assert by_id["services"].status == "success"
    assert by_id["ports"].status == "success"
    assert by_id["storage"].status == "success"
    assert by_id["security"].status == "success"
    assert by_id["deploy"].status == "success"
    assert by_id["health"].status == "success"
    assert calls == ["web-1"] * 8
    assert by_id["services"].facts[2].value == 1
    assert by_id["security"].facts[2].value["PermitRootLogin"] == "no"
    deploy_facts = {fact.key: fact.value for fact in by_id["deploy"].facts}
    assert deploy_facts["middleware_count"] == 2
    assert deploy_facts["middleware"][0] == {
        "name": "nginx",
        "path": "/usr/sbin/nginx",
        "version": "nginx version: nginx/1.24.0",
    }
    assert deploy_facts["units"][0]["workdir"] == "/var/lib/nginx"
    assert deploy_facts["nginx_options"]["conf-path"] == "/etc/nginx/nginx.conf"
    assert deploy_facts["nginx_files"] == ["/etc/nginx/conf.d/default.conf"]
    assert deploy_facts["containers"][0]["status"] == "Up 2 days (healthy)"
    assert "secret" not in deploy_facts["container_env"][0]["value"]
    assert deploy_facts["certs"][0]["subject"] == "CN = example.com"
    health_facts = {fact.key: fact.value for fact in by_id["health"].facts}
    assert health_facts["memory"]["mem_total_mb"] == 7935.0
    assert health_facts["top_cpu"][0]["name"] == "nginx"
    assert health_facts["reboot_required"] is True
    assert health_facts["upgradable_count"] == 17


def test_deploy_collector_reads_scripts_and_nginx_sites() -> None:
    script = "#!/bin/sh\nexport DB_PASSWORD=hunter2\ndocker compose up -d\n"
    compose = "services:\n  db:\n    environment:\n      POSTGRES_PASSWORD: pgpass\n"
    nginx = (
        "server {\n"
        "    listen 443 ssl;\n"
        "    server_name example.com www.example.com;\n"
        "    ssl_certificate /etc/ssl/example.pem;\n"
        "    location / { proxy_pass http://user:secret@10.0.0.5:8080; }\n"
        "}\n"
    )
    encoded = lambda text: base64.b64encode(text.encode()).decode()
    raw = (
        "__OPS_BIN__\nnginx\t/usr/sbin/nginx\n"
        "__OPS_DEPLOY_FILES__\n"
        f"/opt/app/deploy.sh\t{encoded(script)}\n"
        f"/opt/app/docker-compose.yml\t{encoded(compose)}\n"
        "__OPS_NGINX_FILES__\n"
        f"/etc/nginx/conf.d/app.conf\t{encoded(nginx)}\n"
    )
    facts = {fact.key: fact.value for fact in _parse("deploy", raw)}
    assert facts["deploy_script_paths"] == [
        "/opt/app/deploy.sh",
        "/opt/app/docker-compose.yml",
    ]
    deploy_text = facts["deploy_scripts"][0]["content"]
    assert "DB_PASSWORD=***" in deploy_text
    assert "hunter2" not in deploy_text
    assert "pgpass" not in facts["deploy_scripts"][1]["content"]
    site = facts["nginx_sites"][0]
    assert site["server_names"] == ["example.com", "www.example.com"]
    assert site["listen"] == ["443 ssl"]
    assert site["ssl_certificates"] == ["/etc/ssl/example.pem"]
    assert site["targets"] == ["http://user:***@10.0.0.5:8080"]


def test_parse_strips_shell_prompt_prefixes() -> None:
    services = (
        "[root@host ~]# __OPS_RUNNING__\n"
        "nginx.service loaded active running nginx\n"
        "__OPS_FAILED__\n"
        "broken.service loaded failed failed broken\n"
    )
    facts = {fact.key: fact.value for fact in _parse("services", services)}
    assert facts["running"] == ["nginx.service"]
    assert facts["failed"] == ["broken.service"]

    ports = (
        "[root@host ~]# __OPS_PORTS__\n"
        'tcp LISTEN 0 128 0.0.0.0:81 0.0.0.0:* '
        'users:(("nginx",pid=12,fd=7),("nginx",pid=13,fd=7))\n'
    )
    facts = {fact.key: fact.value for fact in _parse("ports", ports)}
    assert facts["ports"][0]["port"] == "81"
    assert facts["ports"][0]["process"] == "nginx"
    assert facts["ports"][0]["pid"] == "12"


def test_nginx_sites_are_split_per_server_block() -> None:
    config = """
    upstream backend {
        server 10.0.0.5:7091;
        server 10.0.0.6:7091;
    }
    server {
        listen 83;
        location / { root /srv/www/mobile/; }
        location /api { proxy_pass http://backend; }
    }
    # server { listen 443 ssl; }
    server {
        listen 81;
        server_name app.example.com;
        location / { root /srv/www/focus/; }
        location /video { proxy_pass http://10.0.0.9:9080/; }
    }
    """
    configs = [{"path": "/etc/nginx/conf.d/app.conf", "content": config}]
    sites = _nginx_sites(configs)
    assert len(sites) == 2
    assert sites[0]["listen"] == ["83"]
    assert "/srv/www/mobile/" in sites[0]["targets"]
    assert sites[0]["locations"][1]["proxy_pass"] == "http://backend"
    assert sites[1]["server_names"] == ["app.example.com"]
    upstreams = _nginx_upstreams(configs)
    assert upstreams[0]["name"] == "backend"
    assert upstreams[0]["servers"] == ["10.0.0.5:7091", "10.0.0.6:7091"]


def test_deploy_wiki_shows_sites_and_update_steps() -> None:
    encoded = lambda text: base64.b64encode(text.encode()).decode()
    service = (
        "#!/bin/bash\n"
        "case $1 in\n"
        "    restart)\n"
        "        ;;\n"
        "    deploy)\n"
        "        ;;\n"
        "    sync-www)\n"
        "        ;;\n"
        "    sync-jar)\n"
        "        ;;\n"
        "esac\n"
        'REMOTE="root@10.0.0.6"\n'
    )
    html = "#!/bin/bash\nserver=$1\nyarn build\n"
    raw = (
        "__OPS_STARTUP_SCRIPTS__\n"
        f"/home/project/service.sh\t{encoded(service)}\n"
        f"/home/project/html.sh\t{encoded(html)}\n"
        "__OPS_RC_LOCAL__\n"
        "touch /var/lock/subsys/local\n"
        "/home/project/service.sh restart nanancl-back\n"
        "__OPS_APP_PROC__\n"
        "##123\n"
        "user=root\n"
        "cwd=/home/project/apps\n"
        "exe=/usr/bin/java\n"
        "cmd=/usr/bin/java -jar /home/project/apps/nanancl-back-0.0.1.jar\n"
        "__OPS_APP_FILES__\n"
        "/home/project/apps/nanancl-back-0.0.1.jar\t2026-01-01 10:00\t1000\n"
        "__OPS_SRC_DIRS__\n"
        "/home/project/src/nanancl-back\n"
    )
    values = {fact.key: fact.value for fact in _parse("deploy", raw)}
    values["ports"] = [{"port": "7091", "pid": "123", "process": "java"}]
    values["nginx_sites"] = [
        {
            "file": "/usr/local/nginx/conf/vhosts/project.conf",
            "listen": ["83"],
            "server_names": [],
            "roots": [],
            "proxies": [],
            "locations": [
                {"match": "/", "root": "/home/project/apps/www/mobile/"},
                {"match": "/api", "proxy_pass": "http://backend"},
            ],
            "targets": ["/home/project/apps/www/mobile/", "http://backend"],
            "ssl_certificates": [],
            "ssl_certificate_keys": [],
            "access_log": [],
            "error_log": [],
        }
    ]
    values["nginx_upstreams"] = [
        {
            "name": "backend",
            "file": "/usr/local/nginx/conf/vhosts/project.conf",
            "servers": ["10.0.0.5:7091", "10.0.0.6:7091"],
        }
    ]
    values["nginx_configs"] = [
        {
            "path": "/usr/local/nginx/conf/vhosts/project.conf",
            "content": "server { listen 83; }",
        }
    ]
    deploy_md = _render_deploy_scripts(values)
    assert "更新发布步骤" in deploy_md
    assert "./service.sh deploy nanancl-back" in deploy_md
    assert "./html.sh mobile" in deploy_md
    assert "./service.sh sync-jar" in deploy_md
    assert "请先完成上面的手工备份" in deploy_md
    nginx_md = _render_nginx(values)
    assert "站点" in nginx_md
    assert "83" in nginx_md
    assert "http://backend" in nginx_md
    assert "10.0.0.5:7091" in nginx_md
    assert "nginx -t && nginx -s reload" in deploy_md

def test_identity_parses_cpu_and_memory() -> None:
    raw = (
        "__OPS_OS__\nPRETTY_NAME=\"Ubuntu 24.04\"\nVERSION_ID=\"24.04\"\n"
        "__OPS_UNAME__\nLinux 6.8.0 x86_64\n"
        "__OPS_CPU__\n4\nIntel(R) Xeon(R) Platinum 8375C CPU @ 2.90GHz\n"
        "__OPS_MEM__\n16.0 GiB\n"
        "__OPS_UPTIME__\nup 2 days\n"
    )

    facts = _parse("identity", raw)
    values = {fact.key: fact.value for fact in facts}

    assert values["cpu.cores"] == "4"
    assert "Xeon" in values["cpu.model"]
    assert values["memory.total"] == "16.0 GiB"
    body = render_category_body("identity", facts)
    assert "CPU 核数" in body and "4" in body
    assert "内存总量" in body and "16.0 GiB" in body


def test_deploy_render_includes_container_inventory() -> None:
    facts = [
        Fact(
            "deploy",
            "containers",
            [
                {
                    "name": "cache",
                    "image": "redis:7",
                    "status": "Up 2 days",
                    "ports": "0.0.0.0:6379->6379/tcp",
                }
            ],
        )
    ]

    body = render_category_body("deploy", facts)

    assert "容器（1）" in body
    assert "cache" in body
    assert "redis:7" in body


def test_docker_empty_state_is_explicit() -> None:
    facts = [
        Fact(
            "deploy",
            "middleware",
            [{"name": "docker", "path": "/usr/bin/docker", "version": "26.1.4"}],
        ),
        Fact("deploy", "containers", []),
    ]

    body = render_category_body("deploy", facts)

    assert "容器（0）" in body
    assert "Docker 已安装" in body
