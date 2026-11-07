"""内置 MCP Server 预设：填写少量字段即可生成标准 MCP 配置。"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

from core.mcp_client import mcp_search_path

DOCKER_CHECK_TTL_SECONDS = 10
_docker_check: dict[str, Any] = {"at": 0.0, "ok": False}

_GITLAB_READ_TOOLS = [
    "discover_tools",
    "health_check",
    "get_file_blame",
    "get_commit_diff",
    "get_commit",
    "list_commits",
    "whoami",
    "list_merge_requests",
    "get_repository_tree",
    "list_labels",
    "list_project_members",
    "list_projects",
    "get_project",
    "list_issue_discussions",
    "get_issue",
    "my_issues",
    "list_issues",
    "get_merge_request_notes",
    "get_merge_request_note",
    "get_merge_request_discussion",
    "mr_discussions",
    "get_merge_request_file_diff",
    "list_merge_request_diffs",
    "list_merge_request_changed_files",
    "get_merge_request_diffs",
    "get_merge_request",
    "list_branches",
    "get_branch",
    "get_file_contents",
    "search_repositories",
    "get_merge_request_approval_state",
]


def _field(
    key: str,
    label: str,
    *,
    target: str = "env",
    secret: bool = False,
    placeholder: str = "",
    help: str = "",
    kind: str = "text",
    required: bool = True,
) -> dict[str, Any]:
    return {
        "key": key,
        "label": label,
        "target": target,
        "secret": secret,
        "placeholder": placeholder,
        "help": help,
        "kind": kind,
        "required": required,
    }


# 版本尽量固定，避免 npx 每次拉取最新版带来的行为漂移和供应链风险。
MCP_PRESETS: tuple[dict[str, Any], ...] = (
    {
        "id": "oracle-oci",
        "title": "Oracle Cloud（OCI）",
        "name": "oracle-oci",
        "category": "云服务",
        "description": "通过 OCI SDK 管理计算、网络、存储、身份等云资源，权限跟随本机 OCI 配置。",
        "command": "uvx",
        "args": ["oracle.oci-cloud-mcp-server@latest"],
        "env": {"OCI_CONFIG_PROFILE": "DEFAULT", "FASTMCP_LOG_LEVEL": "ERROR"},
        "fields": [
            _field(
                "OCI_CONFIG_PROFILE",
                "OCI 配置名",
                placeholder="DEFAULT",
                required=False,
                help="~/.oci/config 中的 profile 名；留空使用 DEFAULT。会话过期需重新 oci session authenticate。",
            )
        ],
        "approval_mode": "always",
        "allowed_tools": [],
        "trust_readonly_annotations": False,
        "timeout_seconds": 90,
        "homepage": "https://github.com/oracle/mcp",
        "notes": "需要 OCI CLI 与 ~/.oci/config；操作权限等于该 profile。Oracle 标注为参考实现，非生产级。",
    },
    {
        "id": "aliyun-oss",
        "title": "阿里云 OSS",
        "name": "aliyun-oss",
        "category": "云服务",
        "description": "查询与操作阿里云对象存储：列 Bucket、看用量、上传/删除对象。",
        "command": "npx",
        "args": ["alibabacloud-oss-mcp-server"],
        "env": {},
        "fields": [
            _field("OSS_ACCESS_KEY_ID", "AccessKey ID", placeholder="LTAI..."),
            _field(
                "OSS_ACCESS_KEY_SECRET",
                "AccessKey Secret",
                secret=True,
                placeholder="AccessKey Secret",
                help="建议使用只读或限定 Bucket 的 RAM 子账号。",
            ),
            _field("OSS_REGION", "地域", placeholder="oss-cn-hangzhou"),
        ],
        "approval_mode": "always",
        "allowed_tools": [],
        "trust_readonly_annotations": False,
        "timeout_seconds": 60,
        "homepage": "https://github.com/aliyun/alibabacloud-oss-mcp-server",
        "notes": "阿里云官方；AK 权限很大，建议 RAM 子账号并限制到具体 Bucket。",
    },
    {
        "id": "tencent-cls",
        "title": "腾讯云日志（CLS）",
        "name": "tencent-cls",
        "category": "云服务",
        "description": "检索腾讯云 CLS 日志、查询指标与告警，适合线上排障。",
        "command": "npx",
        "args": ["-y", "cls-mcp-server@latest"],
        "env": {},
        "fields": [
            _field("TENCENTCLOUD_SECRET_ID", "SecretId", placeholder="AKID..."),
            _field(
                "TENCENTCLOUD_SECRET_KEY",
                "SecretKey",
                secret=True,
                placeholder="SecretKey",
                help="建议使用只读 CLS 权限的子账号密钥。",
            ),
            _field(
                "TENCENTCLOUD_REGION",
                "地域",
                placeholder="ap-guangzhou",
                required=False,
            ),
        ],
        "approval_mode": "always",
        "allowed_tools": [],
        "trust_readonly_annotations": False,
        "timeout_seconds": 60,
        "homepage": "https://github.com/Tencent/cls-mcp-server",
        "notes": "腾讯云官方。工具未声明只读，全部需要审批。",
    },
    {
        "id": "aws-api",
        "title": "AWS",
        "name": "aws",
        "category": "云服务",
        "description": "通过 AWS CLI 调用云 API，覆盖 EC2、S3、IAM、CloudWatch 等服务。",
        "command": "uvx",
        "args": ["--from", "awslabs.aws-api-mcp-server", "awslabs.aws-api-mcp-server"],
        "env": {"AWS_REGION": "us-east-1"},
        "fields": [
            _field("AWS_REGION", "默认地域", placeholder="us-east-1", required=False)
        ],
        "approval_mode": "always",
        "allowed_tools": [],
        "trust_readonly_annotations": False,
        "timeout_seconds": 90,
        "homepage": "https://github.com/awslabs/mcp",
        "notes": "AWS 官方。凭据读取本机 ~/.aws；call_aws 等价于本机 CLI，务必使用最小权限凭据。",
    },
    {
        "id": "azure",
        "title": "Azure",
        "name": "azure",
        "category": "云服务",
        "description": "按服务分组管理 Azure 资源：AKS、App Service、存储、角色权限等。",
        "command": "npx",
        "args": ["-y", "@azure/mcp@latest", "server", "start"],
        "env": {},
        "fields": [],
        "approval_mode": "always",
        "allowed_tools": [],
        "trust_readonly_annotations": False,
        "timeout_seconds": 90,
        "homepage": "https://github.com/Azure/azure-mcp",
        "notes": "微软官方。需先在本机执行 az login 或配置服务主体；工具较多（实测 71 个）。",
    },
    {
        "id": "kubernetes",
        "title": "Kubernetes",
        "name": "kubernetes",
        "category": "容器与编排",
        "description": "查看 K8s 集群：Pod、Deployment、日志、事件，默认禁止破坏性工具。",
        "command": "npx",
        "args": ["-y", "mcp-server-kubernetes"],
        "env": {"ALLOW_ONLY_NON_DESTRUCTIVE_TOOLS": "true"},
        "fields": [
            _field(
                "KUBECONFIG",
                "kubeconfig 路径",
                placeholder="~/.kube/config",
                required=False,
                help="留空使用默认 kubeconfig。",
            )
        ],
        "approval_mode": "auto",
        "allowed_tools": [],
        "trust_readonly_annotations": False,
        "timeout_seconds": 60,
        "homepage": "https://github.com/Flux159/mcp-server-kubernetes",
        "notes": "已用 ALLOW_ONLY_NON_DESTRUCTIVE_TOOLS 限制为只读；工具未审核只读声明，调用仍需审批。",
    },
    {
        "id": "docker",
        "title": "Docker",
        "name": "docker",
        "category": "容器与编排",
        "description": "管理本机 Docker：容器列表、日志、启停、镜像与 Compose 栈。",
        "command": "uvx",
        "args": ["--from", "mcp-server-docker", "mcp-server-docker"],
        "env": {},
        "fields": [
            _field(
                "DOCKER_HOST",
                "Docker 地址",
                placeholder="unix:///var/run/docker.sock",
                required=False,
            )
        ],
        "approval_mode": "always",
        "allowed_tools": [],
        "trust_readonly_annotations": False,
        "timeout_seconds": 60,
        "homepage": "https://github.com/ckreiling/mcp-server-docker",
        "notes": "能启停容器、删除卷，全部工具需要审批。",
    },
    {
        "id": "argocd",
        "title": "Argo CD",
        "name": "argocd",
        "category": "容器与编排",
        "description": "查询 Argo CD 应用的同步状态、健康度、历史与差异，默认只读。",
        "command": "docker",
        "args": [
            "run",
            "-i",
            "--rm",
            "-e",
            "ARGOCD_BASE_URL",
            "-e",
            "ARGOCD_API_TOKEN",
            "-e",
            "MCP_READ_ONLY",
            "argoprojlabs/mcp-for-argocd",
        ],
        "env": {"MCP_READ_ONLY": "true"},
        "fields": [
            _field(
                "ARGOCD_BASE_URL",
                "Argo CD 地址",
                placeholder="https://argocd.example.com",
            ),
            _field(
                "ARGOCD_API_TOKEN",
                "API Token",
                secret=True,
                placeholder="Argo CD 账号 Token",
            ),
        ],
        "approval_mode": "auto",
        "allowed_tools": [],
        "trust_readonly_annotations": False,
        "timeout_seconds": 60,
        "homepage": "https://github.com/argoproj-labs/mcp-for-argocd",
        "requires_docker": True,
        "notes": "已通过 MCP_READ_ONLY=true 限制为只读；首次运行需拉取镜像。",
    },
    {
        "id": "terraform",
        "title": "Terraform",
        "name": "terraform",
        "category": "容器与编排",
        "description": "查询 Terraform Registry 的 Provider、模块与文档，辅助编写和校验配置。",
        "command": "docker",
        "args": [
            "run",
            "-i",
            "--rm",
            "-e",
            "TFE_TOKEN",
            "hashicorp/terraform-mcp-server",
        ],
        "env": {},
        "fields": [
            _field(
                "TFE_TOKEN",
                "Terraform Cloud Token",
                secret=True,
                placeholder="可选，仅访问私有 Registry 时需要",
                required=False,
            )
        ],
        "approval_mode": "always",
        "allowed_tools": [],
        "trust_readonly_annotations": False,
        "timeout_seconds": 60,
        "homepage": "https://github.com/hashicorp/terraform-mcp-server",
        "requires_docker": True,
        "notes": "HashiCorp 官方；只提供 Registry 与文档查询，不执行 apply。首次运行需拉取镜像。",
    },
    {
        "id": "prometheus",
        "title": "Prometheus",
        "name": "prometheus",
        "category": "监控与告警",
        "description": "执行 PromQL 即时/范围查询，查看指标元数据与抓取目标状态。",
        "command": "uvx",
        "args": ["--from", "prometheus-mcp-server", "prometheus-mcp-server"],
        "env": {},
        "fields": [
            _field("PROMETHEUS_URL", "Prometheus 地址", placeholder="http://localhost:9090")
        ],
        "approval_mode": "auto",
        "allowed_tools": [
            "health_check",
            "execute_query",
            "execute_range_query",
            "list_metrics",
            "get_metric_metadata",
            "get_targets",
        ],
        "trust_readonly_annotations": True,
        "timeout_seconds": 60,
        "homepage": "https://github.com/pab1it0/prometheus-mcp-server",
        "notes": "六个查询类工具均声明只读，已审核并免审批。",
    },
    {
        "id": "grafana",
        "title": "Grafana",
        "name": "grafana",
        "category": "监控与告警",
        "description": "查询 Grafana 面板、数据源、告警规则与日志，辅助定位问题。",
        "command": "docker",
        "args": [
            "run",
            "-i",
            "--rm",
            "-e",
            "GRAFANA_URL",
            "-e",
            "GRAFANA_SERVICE_ACCOUNT_TOKEN",
            "grafana/mcp-grafana",
            "-t",
            "stdio",
        ],
        "env": {},
        "fields": [
            _field("GRAFANA_URL", "Grafana 地址", placeholder="http://localhost:3000"),
            _field(
                "GRAFANA_SERVICE_ACCOUNT_TOKEN",
                "Service Account Token",
                secret=True,
                placeholder="glsa_...",
            ),
        ],
        "approval_mode": "auto",
        "allowed_tools": [],
        "trust_readonly_annotations": False,
        "timeout_seconds": 60,
        "homepage": "https://github.com/grafana/mcp-grafana",
        "requires_docker": True,
        "notes": "Grafana 官方；工具未审核只读声明，调用需要审批。首次运行需拉取镜像。",
    },
    {
        "id": "pagerduty",
        "title": "PagerDuty",
        "name": "pagerduty",
        "category": "监控与告警",
        "description": "查询值班表、事件与告警，辅助线上事件响应。",
        "command": "uvx",
        "args": ["--from", "pagerduty-mcp", "pagerduty-mcp"],
        "env": {},
        "fields": [
            _field(
                "PAGERDUTY_USER_API_KEY",
                "User API Key",
                secret=True,
                placeholder="u+...",
            )
        ],
        "approval_mode": "always",
        "allowed_tools": [],
        "trust_readonly_annotations": False,
        "timeout_seconds": 60,
        "homepage": "https://github.com/PagerDuty/pagerduty-mcp-server",
        "notes": "PagerDuty 官方。能创建/确认事件，全部工具需要审批。",
    },
    {
        "id": "postgres",
        "title": "PostgreSQL",
        "name": "postgres",
        "category": "数据库",
        "description": "只读排查 PostgreSQL：表结构、索引、执行计划与慢查询分析。",
        "command": "docker",
        "args": [
            "run",
            "-i",
            "--rm",
            "-e",
            "DATABASE_URI",
            "crystaldba/postgres-mcp",
            "--access-mode=restricted",
        ],
        "env": {},
        "fields": [
            _field(
                "DATABASE_URI",
                "连接串",
                secret=True,
                placeholder="postgresql://user:pass@host:5432/db",
                help="包含密码，会加密保存；建议使用只读数据库账号。",
            )
        ],
        "approval_mode": "auto",
        "allowed_tools": [],
        "trust_readonly_annotations": False,
        "timeout_seconds": 60,
        "homepage": "https://github.com/crystaldba/postgres-mcp",
        "requires_docker": True,
        "notes": "以 restricted（只读）模式启动；工具未审核只读声明，调用需要审批。首次运行需拉取镜像。",
    },
    {
        "id": "mysql",
        "title": "MySQL",
        "name": "mysql",
        "category": "数据库",
        "description": "查看 MySQL 表结构、采样数据并执行 SQL，读类工具可免审批。",
        "command": "uvx",
        "args": ["--from", "mysql-mcp-server", "mysql_mcp_server"],
        "env": {"MYSQL_PORT": "3306"},
        "fields": [
            _field("MYSQL_HOST", "主机", placeholder="127.0.0.1"),
            _field("MYSQL_PORT", "端口", placeholder="3306", required=False),
            _field("MYSQL_USER", "用户名", placeholder="readonly"),
            _field("MYSQL_PASSWORD", "密码", secret=True, placeholder="密码"),
            _field("MYSQL_DATABASE", "数据库", placeholder="app"),
        ],
        "approval_mode": "auto",
        "allowed_tools": ["get_schema_info", "get_table_sample", "execute_sql"],
        "trust_readonly_annotations": True,
        "timeout_seconds": 60,
        "homepage": "https://github.com/designcomputer/mysql_mcp_server",
        "notes": "查看结构与采样免审批；execute_sql 仍需要审批。",
    },
    {
        "id": "redis",
        "title": "Redis",
        "name": "redis",
        "category": "数据库",
        "description": "查看与操作 Redis：键、哈希、列表、JSON 与向量，共 53 个工具。",
        "command": "uvx",
        "args": ["--from", "redis-mcp-server", "redis-mcp-server"],
        "env": {"REDIS_HOST": "127.0.0.1", "REDIS_PORT": "6379"},
        "fields": [
            _field("REDIS_HOST", "主机", placeholder="127.0.0.1", required=False),
            _field("REDIS_PORT", "端口", placeholder="6379", required=False),
            _field(
                "REDIS_PASSWORD",
                "密码",
                secret=True,
                placeholder="无密码可留空",
                required=False,
            ),
        ],
        "approval_mode": "always",
        "allowed_tools": [],
        "trust_readonly_annotations": False,
        "timeout_seconds": 60,
        "homepage": "https://github.com/redis/mcp-redis",
        "notes": "包含 set/del 等写操作，全部工具需要审批。",
    },
    {
        "id": "oracle-sqlcl",
        "title": "Oracle 数据库（SQLcl）",
        "name": "oracle-db",
        "category": "数据库",
        "description": "用 SQLcl 内置 MCP 连接 Oracle 数据库，执行 SQL/PLSQL 并分析结果。",
        "command": "sql",
        "args": ["-mcp"],
        "env": {},
        "fields": [],
        "approval_mode": "always",
        "allowed_tools": [],
        "trust_readonly_annotations": False,
        "timeout_seconds": 90,
        "homepage": "https://docs.oracle.com/en/database/oracle/sql-developer-vscode/25.3/sqdnx/starting-and-managing-sqlcl-mcp-server.html",
        "notes": "需要本机安装 Oracle SQLcl 25.2+（sql 命令）；连接信息在 SQLcl 里保存。能执行写 SQL，全部需要审批。",
    },
    {
        "id": "elasticsearch",
        "title": "Elasticsearch",
        "name": "elasticsearch",
        "category": "数据库",
        "description": "查看索引、映射、分片并检索文档，用于日志与搜索排障。",
        "command": "npx",
        "args": ["-y", "@elastic/mcp-server-elasticsearch"],
        "env": {},
        "fields": [
            _field("ES_URL", "Elasticsearch 地址", placeholder="http://localhost:9200"),
            _field(
                "ES_API_KEY",
                "API Key",
                secret=True,
                placeholder="Base64 API Key（也可用 ES_USERNAME/ES_PASSWORD）",
            ),
        ],
        "approval_mode": "always",
        "allowed_tools": [],
        "trust_readonly_annotations": False,
        "timeout_seconds": 60,
        "homepage": "https://github.com/elastic/mcp-server-elasticsearch",
        "notes": "Elastic 官方；工具未声明只读，全部需要审批。",
    },
    {
        "id": "gitlab",
        "title": "GitLab",
        "name": "gitlab",
        "category": "开发协作",
        "description": "查询项目、代码、提交、MR 与 Issue；默认只开放读类工具。",
        "command": "npx",
        "args": ["-y", "@zereight/mcp-gitlab"],
        "env": {},
        "fields": [
            _field(
                "GITLAB_API_URL",
                "GitLab API 地址",
                placeholder="https://gitlab.com/api/v4",
            ),
            _field(
                "GITLAB_PERSONAL_ACCESS_TOKEN",
                "Personal Access Token",
                secret=True,
                placeholder="glpat-...",
            ),
        ],
        "approval_mode": "auto",
        "allowed_tools": _GITLAB_READ_TOOLS,
        "trust_readonly_annotations": True,
        "timeout_seconds": 60,
        "homepage": "https://github.com/zereight/gitlab-mcp",
        "notes": "默认只开放 31 个读类工具且免审批；需要创建 MR/Issue 时，在已安装里编辑允许工具。",
    },
    {
        "id": "email",
        "title": "QQ 邮箱",
        "name": "email",
        "category": "个人效率",
        "description": "通过 IMAP/SMTP 检索、阅读和发送 QQ 邮件，使用邮箱授权码登录。",
        "command": "npx",
        "args": ["--yes", "--package=mcp-mail-server@2.1.2", "mcp-mail-server"],
        "env": {
            "IMAP_HOST": "imap.qq.com",
            "IMAP_PORT": "993",
            "IMAP_SECURE": "true",
            "IMAP_TLS_REJECT_UNAUTHORIZED": "true",
            "SMTP_HOST": "smtp.qq.com",
            "SMTP_PORT": "465",
            "SMTP_SECURE": "true",
            "SMTP_TLS_REJECT_UNAUTHORIZED": "true",
        },
        "fields": [
            _field("EMAIL_USER", "邮箱地址", placeholder="123456@qq.com"),
            _field(
                "EMAIL_PASS",
                "授权码",
                secret=True,
                placeholder="16 位授权码",
                help="QQ 邮箱：设置 → 账号 → 开启 IMAP/SMTP 服务后生成，不是 QQ 密码。",
            ),
        ],
        "approval_mode": "always",
        "allowed_tools": [
            "check_connection",
            "list_mailboxes",
            "search_messages",
            "get_message",
            "get_messages",
            "send_email",
            "reply_to_email",
        ],
        "trust_readonly_annotations": False,
        "timeout_seconds": 60,
        "homepage": "https://github.com/yunfeizhu/mcp-mail-server",
        "notes": "全部工具需要审批；不开放删除、移动邮件或本地附件读写。需要 Node.js 22.13 或更高版本。",
    },
    {
        "id": "obsidian",
        "title": "Obsidian 笔记库",
        "name": "obsidian",
        "category": "个人效率",
        "description": "直接读写 Obsidian 笔记库目录中的 Markdown 笔记，无需安装插件、无需打开 Obsidian。",
        "command": "npx",
        "args": ["-y", "@modelcontextprotocol/server-filesystem@2.0.0", "{vault_path}"],
        "env": {},
        "fields": [
            _field(
                "vault_path",
                "笔记库目录",
                target="arg",
                kind="directory",
                placeholder="/Users/me/Documents/MyVault",
                help="Server 只能访问该目录及其子目录。",
            )
        ],
        "approval_mode": "auto",
        "allowed_tools": [
            "list_allowed_directories",
            "list_directory",
            "directory_tree",
            "search_files",
            "get_file_info",
            "read_text_file",
            "read_multiple_files",
            "write_file",
            "edit_file",
            "create_directory",
        ],
        "trust_readonly_annotations": True,
        "timeout_seconds": 60,
        "homepage": "https://github.com/modelcontextprotocol/servers/tree/main/src/filesystem",
        "notes": "读取类工具免审批；写入、编辑、新建目录需要审批。",
    },
    {
        "id": "cloudflare-api",
        "title": "Cloudflare API",
        "name": "cloudflare",
        "category": "云服务",
        "description": "通过 Cloudflare 官方远程 MCP 管理账户资源：Workers、DNS、R2、D1、KV、安全与网络配置等。",
        "command": "npx",
        "args": ["-y", "mcp-remote", "https://mcp.cloudflare.com/mcp"],
        "env": {},
        "fields": [],
        "approval_mode": "always",
        "allowed_tools": [],
        "trust_readonly_annotations": False,
        "timeout_seconds": 60,
        "homepage": "https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/",
        "notes": (
            "本机 MCP 客户端走 stdio，这里用 mcp-remote 桥接 Cloudflare 的 Streamable HTTP 端点。"
            "首次使用需先在终端执行 `npx -y mcp-remote https://mcp.cloudflare.com/mcp` 完成浏览器 OAuth，"
            "凭证缓存在 ~/.mcp-auth，之后应用内可直接启动；所有工具调用需审批。"
        ),
    },
    {
        "id": "cloudflare-docs",
        "title": "Cloudflare 文档",
        "name": "cloudflare-docs",
        "category": "云服务",
        "description": "检索 Cloudflare 官方文档与最佳实践（无需登录）：Workers、DNS、R2、D1、安全与网络配置等。",
        "command": "npx",
        "args": ["-y", "mcp-remote", "https://docs.mcp.cloudflare.com/mcp"],
        "env": {},
        "fields": [],
        "approval_mode": "auto",
        "allowed_tools": [
            "search_cloudflare_documentation",
            "migrate_pages_to_workers_guide",
        ],
        "trust_readonly_annotations": True,
        "timeout_seconds": 60,
        "homepage": "https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/",
        "notes": (
            "无需登录的官方文档 MCP。首次启动时 npx 会下载 mcp-remote，初始化可能稍慢；"
            "若第一次显示启动失败，稍等一分钟会自动重试。"
        ),
    },
)


class McpPresetError(ValueError):
    pass


def _obsidian_config_paths() -> list[Path]:
    home = Path.home()
    if sys.platform == "darwin":
        return [home / "Library" / "Application Support" / "obsidian" / "obsidian.json"]
    if sys.platform.startswith("win"):
        appdata = os.environ.get("APPDATA")
        return [Path(appdata) / "obsidian" / "obsidian.json"] if appdata else []
    return [home / ".config" / "obsidian" / "obsidian.json"]


def detect_obsidian_vaults(config_paths: list[Path] | None = None) -> list[str]:
    vaults: list[str] = []
    for config in config_paths if config_paths is not None else _obsidian_config_paths():
        try:
            data = json.loads(config.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not isinstance(data, dict) or not isinstance(data.get("vaults"), dict):
            continue
        for item in data["vaults"].values():
            if not isinstance(item, dict):
                continue
            path = item.get("path")
            if isinstance(path, str) and path and Path(path).is_dir() and path not in vaults:
                vaults.append(path)
    return vaults


def command_available(command: str) -> bool:
    search_path = mcp_search_path(os.environ.get("PATH"), os.environ.get("HOME"))
    return shutil.which(command, path=search_path) is not None


def docker_available() -> bool:
    now = time.monotonic()
    if now - _docker_check["at"] < DOCKER_CHECK_TTL_SECONDS:
        return bool(_docker_check["ok"])
    ok = False
    try:
        result = subprocess.run(
            ["docker", "info", "--format", "{{.ServerVersion}}"],
            capture_output=True,
            text=True,
            timeout=3,
        )
        ok = result.returncode == 0
    except (OSError, subprocess.SubprocessError):
        ok = False
    _docker_check.update(at=now, ok=ok)
    return ok


def _runtime_status(preset: dict[str, Any]) -> tuple[bool, str]:
    command = str(preset["command"])
    if not command_available(command):
        hints = {
            "npx": "未找到 npx，请先安装 Node.js",
            "uvx": "未找到 uvx，请先安装 uv",
            "sql": "未找到 sql，请先安装 Oracle SQLcl",
            "docker": "未找到 docker，请先安装 Docker",
        }
        return False, hints.get(command, f"未找到 {command}")
    if preset.get("requires_docker") and not docker_available():
        return False, "Docker 未运行，请先启动 Docker"
    return True, ""


def preset_runtime_status(preset_id: str) -> tuple[bool, str]:
    preset = next((item for item in MCP_PRESETS if item["id"] == preset_id), None)
    if preset is None:
        raise McpPresetError(f"未知的 MCP 预设：{preset_id}")
    return _runtime_status(preset)


def list_presets() -> list[dict[str, Any]]:
    result: list[dict[str, Any]] = []
    for preset in MCP_PRESETS:
        item = json.loads(json.dumps(preset))
        item.pop("env", None)
        available, hint = _runtime_status(preset)
        item["runtime_available"] = available
        item["runtime_hint"] = hint
        if preset["id"] == "obsidian":
            item["fields"][0]["suggestions"] = detect_obsidian_vaults()
        result.append(item)
    return result


def build_server_payload(
    preset_id: str, values: dict[str, Any], name: str | None = None
) -> dict[str, Any]:
    preset = next((item for item in MCP_PRESETS if item["id"] == preset_id), None)
    if preset is None:
        raise McpPresetError(f"未知的 MCP 预设：{preset_id}")
    env = dict(preset.get("env") or {})
    arg_values: dict[str, str] = {}
    for field in preset["fields"]:
        value = str(values.get(field["key"]) or "").strip()
        if not value:
            if field.get("required", True):
                raise McpPresetError(f"请填写{field['label']}")
            continue
        if "\n" in value or "\r" in value:
            raise McpPresetError(f"{field['label']}不能包含换行")
        if field.get("kind") == "directory":
            value = os.path.expanduser(value)
            if not os.path.isabs(value) or not os.path.isdir(value):
                raise McpPresetError(f"{field['label']}不存在或不是目录：{value}")
        if field["target"] == "env":
            env[field["key"]] = value
        else:
            arg_values[field["key"]] = value
    args = list(preset["args"])
    for key, value in arg_values.items():
        placeholder = f"{{{key}}}"
        args = [item.replace(placeholder, value) for item in args]
    return {
        "name": (name or "").strip() or preset["name"],
        "description": preset["title"],
        "command": preset["command"],
        "args": args,
        "env": env,
        "enabled": True,
        "approval_mode": preset["approval_mode"],
        "allowed_tools": list(preset["allowed_tools"]),
        "trust_readonly_annotations": preset["trust_readonly_annotations"],
        "timeout_seconds": preset["timeout_seconds"],
    }
