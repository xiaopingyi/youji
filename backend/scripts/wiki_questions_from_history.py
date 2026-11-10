#!/usr/bin/env python3
"""从历史会话提取真实问题候选（只读；本地文件；不打印内容）。"""

from __future__ import annotations

import argparse
import json
import re
import sqlite3
from collections import Counter
from datetime import datetime
from pathlib import Path

OPS_WORDS = (
    "服务", "端口", "磁盘", "内存", "cpu", "负载", "nginx", "docker", "容器",
    "备份", "恢复", "日志", "主机", "服务器", "部署", "重启", "数据库",
    "postgres", "mysql", "redis", "k8s", "kubernetes", "证书", "防火墙",
    "ssh", "进程", "systemd", "文件", "目录", "域名", "接口", "报错", "告警",
    "监控", "巡检", "清理", "配置", "权限", "证书", "升级", "回滚", "发布",
)
GENERIC = {
    "你好", "好的", "继续", "可以", "嗯", "谢谢", "测试", "hello", "hi", "ok",
}
SECRET_RE = re.compile(
    r"(?i)(password|passwd|pwd|token|secret|api[_-]?key|cookie|session|sess|sig|accts)\s*[:=]\s*\S+"
    r"|sk-[A-Za-z0-9]{8,}|-----BEGIN [^-]+KEY-----"
    r"|/setcookie|gld:|(?:cookie|session|sess|sig|accts)\s*[:=]"
)
TEST_TITLE_RE = re.compile(r"(?i)e2e|stub|fixture|demo|验收")
BAD_CONTENT = ("<untrusted_content>", "tool_result", "tool_call", "```")


def _normalize(text: str) -> str:
    return re.sub(r"\s+", " ", text).strip()


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--db",
        default=str(Path.home() / ".ops-agent-dev" / "ops-agent.db"),
    )
    parser.add_argument(
        "--out",
        default=str(
            Path.home() / ".ops-agent-eval" / "real_questions_candidates.jsonl"
        ),
    )
    parser.add_argument("--limit", type=int, default=60)
    parser.add_argument("--per-session", type=int, default=4)
    args = parser.parse_args()

    db = Path(args.db).expanduser()
    out = Path(args.out).expanduser()
    conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    sessions = {
        row[0]: row
        for row in conn.execute(
            "SELECT id, title, workspace_id, created_at FROM sessions"
        ).fetchall()
    }
    rows = conn.execute(
        "SELECT session_id, content, attachment_ids, created_at "
        "FROM messages WHERE role='user' ORDER BY created_at DESC"
    ).fetchall()
    conn.close()

    skipped: Counter[str] = Counter()
    seen: set[str] = set()
    per_session: Counter[str] = Counter()
    candidates: list[dict] = []
    for session_id, content, attachment_ids, created_at in rows:
        session = sessions.get(session_id)
        if not session:
            skipped["no_session"] += 1
            continue
        _, title, workspace_id, session_created = session
        if not workspace_id:
            skipped["no_workspace"] += 1
            continue
        if title and TEST_TITLE_RE.search(str(title)):
            skipped["test_session"] += 1
            continue
        text = _normalize(str(content or ""))
        if len(text) < 6 or len(text) > 400:
            skipped["length"] += 1
            continue
        if text.lower() in GENERIC:
            skipped["generic"] += 1
            continue
        if text.count("\n") > 3 or any(token in text for token in BAD_CONTENT):
            skipped["log_or_code"] += 1
            continue
        if SECRET_RE.search(text):
            skipped["secret_like"] += 1
            continue
        if attachment_ids and str(attachment_ids) not in ("[]", "null", "None"):
            skipped["attachment"] += 1
            continue
        key = re.sub(r"[\s，。！？、；：,.!?;:]+", "", text.lower())
        if key in seen:
            skipped["duplicate"] += 1
            continue
        if per_session[session_id] >= max(1, args.per_session):
            skipped["session_limit"] += 1
            continue
        seen.add(key)
        per_session[session_id] += 1
        lower = text.lower()
        score = sum(1 for word in OPS_WORDS if word in lower)
        candidates.append(
            {
                "id": "",  # 排序后编号
                "workspace_id": str(workspace_id),
                "source_session_id": str(session_id),
                "source_session_title": str(title or ""),
                "source_created_at": str(created_at or "")[:10],
                "query": text,
                "query_source": "history",
                "label_status": "unlabeled",
                "page_id": "",
                "page_title": "",
                "expected_page_id": "",
                "acceptable_page_ids": [],
                "labeler": "",
                "notes": "来自历史会话；需人工标注页面",
                "_score": score,
                "_created": str(created_at or ""),
            }
        )

    candidates.sort(key=lambda item: (item["_score"], item["_created"]), reverse=True)
    candidates = candidates[: max(1, args.limit)]
    for index, item in enumerate(candidates, start=1):
        item["id"] = f"real-{index:03d}"
        item.pop("_score", None)
        item.pop("_created", None)

    out.parent.mkdir(parents=True, exist_ok=True)
    if out.exists():
        out.with_suffix(".jsonl.bak").write_bytes(out.read_bytes())
    out.write_text(
        "\n".join(json.dumps(item, ensure_ascii=False) for item in candidates)
        + "\n",
        encoding="utf-8",
    )
    print(
        f"candidates={len(candidates)} sessions={len(sessions)} "
        f"user_messages={len(rows)} out={out}"
    )
    print("skipped=" + json.dumps(dict(skipped), ensure_ascii=False, sort_keys=True))
    print("提示：文件含真实问题与会话标题，默认在仓库外；不要提交。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())