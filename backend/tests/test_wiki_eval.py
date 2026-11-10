"""Wiki 检索评测基线。"""

from __future__ import annotations

from pathlib import Path

from sqlalchemy import create_engine

from core.db import init_db, make_session_factory
from ops_agent.repo import SqlRepository
from ops_agent.wiki_eval import evaluate_wiki_retrieval, load_wiki_eval_cases


def _repo_workspace():
    engine = create_engine("sqlite:///:memory:")
    init_db(engine)
    repo = SqlRepository(make_session_factory(engine))
    workspace = repo.create_workspace(
        name="评测项目",
        description=None,
        folders=[],
        instructions=None,
        enabled=True,
    )
    return repo, workspace


def _seed(repo: SqlRepository, workspace_id: str) -> None:
    pages = [
        (
            "web-01",
            "web-01 磁盘巡检手册",
            "## 磁盘使用率\n\n/var 使用率 78%，日志目录 /var/log/nginx 占用 8.2G。"
            "\n\n## 清理\n\n先 logrotate 压缩归档，再删除 30 天前日志。",
        ),
        (
            "web-02",
            "web-02 Nginx 排障",
            "## 502\n\nNginx 502 来自上游 php-fpm 超时，查看 /var/log/nginx/error.log。",
        ),
        (
            "db-01",
            "数据库手册",
            "## PostgreSQL\n\nPostgreSQL 15，数据目录 /data/pg，端口 5432，备份用 pg_dump。",
        ),
        (
            "backup-01",
            "备份手册",
            "## 备份目录\n\n备份目录 /data/backup，每日 02:00 用 rsync 同步，保留 14 天，恢复先校验。",
        ),
        (
            "cache-01",
            "缓存手册",
            "## Redis\n\nRedis 7，端口 6379，密码 requirepass，持久化 RDB + AOF，maxmemory 淘汰策略。",
        ),
        (
            "k8s-01",
            "Kubernetes 集群手册",
            "## 集群\n\nKubernetes 1.30，kubeconfig 路径 /etc/kubernetes/admin.conf，"
            "查看节点状态、namespace 列表与 Pod 日志用 kubectl。",
        ),
        (
            "cert-01",
            "TLS 证书手册",
            "## 证书\n\nTLS 证书路径 /etc/nginx/ssl，到期 2027-03，certbot 自动续期。",
        ),
        (
            "fw-01",
            "防火墙手册",
            "## 端口\n\n防火墙 firewalld 开放（放行）80 与 443 端口，规则用 firewall-cmd 查看。",
        ),
    ]
    for scope_id, title, content in pages:
        repo.upsert_wiki_page(
            workspace_id=workspace_id,
            scope_type="server",
            scope_id=scope_id,
            category="handbook",
            title=title,
            content_md=content,
        )


def test_wiki_retrieval_baseline() -> None:
    repo, workspace = _repo_workspace()
    _seed(repo, workspace.id)
    cases = load_wiki_eval_cases(
        Path(__file__).parent / "fixtures" / "wiki_eval_labeled.jsonl"
    )
    assert len(cases) >= 48

    summary = evaluate_wiki_retrieval(
        repo, workspace.id, cases, top_k=3
    )

    assert summary["positive_cases"] == len(cases)
    assert summary["hit_rate"] >= 0.85, summary
    assert summary["mrr"] >= 0.6, summary
    assert summary["zero_result_rate"] == 0.0

def test_eval_supports_expected_page_id() -> None:
    repo, workspace = _repo_workspace()
    page, _ = repo.upsert_wiki_page(
        workspace_id=workspace.id,
        scope_type="server",
        scope_id="web-01",
        category="handbook",
        title="web-01 磁盘巡检手册",
        content_md="## 磁盘\n\n/var 使用率 78%，需要清理日志。",
    )

    summary = evaluate_wiki_retrieval(
        repo,
        workspace.id,
        [{"query": "磁盘使用率", "expected_page_id": page.id}],
        top_k=3,
    )

    assert summary["hit_rate"] == 1.0
    assert summary["mrr"] == 1.0


def test_eval_accepts_alternate_pages() -> None:
    repo, workspace = _repo_workspace()
    primary, _ = repo.upsert_wiki_page(
        workspace_id=workspace.id,
        scope_type="server",
        scope_id="web-01",
        category="handbook",
        title="磁盘手册",
        content_md="## 磁盘\n\n/var 使用率 78%。",
    )
    alternate, _ = repo.upsert_wiki_page(
        workspace_id=workspace.id,
        scope_type="server",
        scope_id="web-02",
        category="handbook",
        title="中间件手册",
        content_md="## 中间件\n\nnginx 1.26。",
    )

    summary = evaluate_wiki_retrieval(
        repo,
        workspace.id,
        [
            {
                "query": "nginx 版本",
                "expected_page_id": primary.id,
                "acceptable_page_ids": [alternate.id],
            }
        ],
        top_k=3,
    )

    assert summary["hit_rate"] == 1.0
    assert summary["mrr"] == 1.0
