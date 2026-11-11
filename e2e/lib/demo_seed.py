import json, os, sys
from pathlib import Path
sys.path.insert(0, "src")
from core.config import Settings
from core.db import make_engine, make_session_factory
from core.db.models.conversation import RunEventRecord
from core.storage import ensure_database_url
from ops_agent.repo import SqlRepository

data_dir, workspace_id, server_ids = sys.argv[1], sys.argv[2], json.loads(sys.argv[3])
os.environ["OPS_AGENT_DATA_DIR"] = data_dir
os.environ.setdefault("OPS_AGENT_STORAGE", "local")
engine = make_engine(ensure_database_url(Settings.from_env()))
repo = SqlRepository(make_session_factory(engine))

def seed_turn(title, question, steps, answer):
    session = repo.create_session(title=title, permission_mode="auto", workspace_id=workspace_id)
    run = repo.create_run(session.id, question)
    rows = []
    seq = 1
    for kind, payload in steps:
        seq += 1
        rows.append(RunEventRecord(run_id=run.id, seq=seq, kind=kind, payload=payload))
    with make_session_factory(engine)() as db:
        db.add_all(rows)
        db.commit()
    repo.add_message(session.id, "assistant", answer, run_id=run.id)
    repo.finish_run(run.id, status="succeeded", answer=answer)
    return session.id

df_out = """Filesystem      Size  Used Avail Use% Mounted on
/dev/vda1        80G   58G   22G  73% /
/dev/vdb1        40G   31G  9.0G  78% /var"""
du_out = """8.2G  /var/log/nginx
2.1G  /var/log/journal
1.3G  /var/log/app
0.4G  /var/log/audit"""

seed_turn(
    "web-01 磁盘巡检",
    "检查 web-01 的磁盘使用率，告诉我是否需要清理。",
    [
        ("assistant_thinking", {"content": "先看整体挂载点使用率，再定位 /var 下的大目录。两条命令互不依赖，同轮发出。"}),
        ("agent_step", {"step": 1, "narration": "", "reasoning_chars": 48, "elapsed_ms": 1240, "tools": ["run_command", "run_command"]}),
        ("tool_call", {"id": "call_1", "name": "run_command", "arguments": json.dumps({"host": "web-01", "command": "df -h / /var"})}),
        ("tool_call", {"id": "call_2", "name": "run_command", "arguments": json.dumps({"host": "web-01", "command": "du -sh /var/log/* | sort -rh | head -5"})}),
        ("tool_result", {"id": "call_1", "name": "run_command", "ok": True, "content": df_out}),
        ("tool_result", {"id": "call_2", "name": "run_command", "ok": True, "content": du_out}),
    ],
    """## web-01 磁盘使用率

| 挂载点 | 容量 | 已用 | 可用 | 使用率 |
|---|---|---|---|---|
| / | 80G | 58G | 22G | 73% |
| /var | 40G | 31G | 9G | **78%** |

**结论：需要关注，暂不用紧急清理。** /var 使用率 78%，大头是 /var/log（12G），其中 nginx 访问日志 8.2G。

建议：
1. nginx 日志接入 logrotate，压缩保留 14 天
2. 清理 /var/log 下 30 天前的归档文件

需要我生成清理变更单吗？写操作会先请你审批。""",
)

seed_turn(
    "web-02 nginx 502 排查",
    "web-02 的 nginx 间歇性 502，帮我定位原因。",
    [
        ("assistant_thinking", {"content": "先确认 nginx 进程状态，再看 error.log 里 502 对应的上游错误。"}),
        ("agent_step", {"step": 1, "narration": "", "reasoning_chars": 34, "elapsed_ms": 980, "tools": ["run_command"]}),
        ("tool_call", {"id": "call_1", "name": "run_command", "arguments": json.dumps({"host": "web-02", "command": "systemctl status nginx --no-pager"})}),
        ("tool_result", {"id": "call_1", "name": "run_command", "ok": True, "content": "nginx.service - A high performance web server\n   Active: active (running) since Mon 2026-11-02 09:12:44 UTC; 5 days ago"}),
        ("agent_step", {"step": 2, "narration": "", "reasoning_chars": 22, "elapsed_ms": 870, "tools": ["run_command"]}),
        ("tool_call", {"id": "call_2", "name": "run_command", "arguments": json.dumps({"host": "web-02", "command": "tail -n 50 /var/log/nginx/error.log"})}),
        ("tool_result", {"id": "call_2", "name": "run_command", "ok": True, "content": "2026/11/07 08:02:11 [error] 218#218: *912 upstream timed out (110: Connection timed out) while reading response header from upstream, upstream: \"fastcgi://127.0.0.1:9000\"\n2026/11/07 08:02:44 [error] 218#218: *918 upstream timed out (110: Connection timed out) while reading response header from upstream"}),
    ],
    """**定位结论：502 来自上游 php-fpm 响应超时，不是 nginx 本身。**

- nginx 进程 active，已稳定运行 5 天
- error.log 里 502 时段全是 `upstream timed out (110)`，上游 `fastcgi://127.0.0.1:9000`

建议按序处理：
1. 看 php-fpm slowlog 确认慢在哪个接口（`/var/log/php-fpm/slow.log`）
2. 临时缓解：`pm.max_children` 从 16 调到 32（需要重启 php-fpm，会走审批）
3. 根治：慢接口加缓存或异步化

要我继续看 php-fpm 的 slowlog 吗？""",
)

for sid, role in zip(server_ids, ["web", "web", "db", "cache"]):
    repo.add_project_resource(workspace_id, sid, environment="production", role=role)

repo.upsert_wiki_page(
    workspace_id=workspace_id,
    scope_type="project",
    scope_id=workspace_id,
    category="manual",
    title="磁盘巡检手册",
    content_md="""# 磁盘巡检手册

## 巡检频率
- 每日 09:00 自动巡检全部生产主机
- 使用率 > 80% 触发告警，> 90% 电话升级

## 标准处置
1. `df -h` 确认挂载点使用率
2. `du -sh /var/log/* | sort -rh | head -5` 定位大目录
3. 日志类：logrotate 压缩保留 14 天
4. 业务数据类：生成变更单，审批后清理

## 常用命令
| 场景 | 命令 |
|---|---|
| 整体使用率 | df -h |
| 大目录定位 | du -sh /var/log/* |
|  inode 耗尽 | df -i |
""",
)
engine.dispose()
print("seeded")
