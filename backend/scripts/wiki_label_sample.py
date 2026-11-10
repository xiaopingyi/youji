#!/usr/bin/env python3
"""从真实 Wiki 生成待人工确认的评测候选；默认写到仓库外，不打印标题/正文。"""

from __future__ import annotations

import argparse
import json
import re
import sqlite3
from pathlib import Path

HEADING_RE = re.compile(r"^#{1,6}\s+(.+?)\s*$")


def _clean_title(title: str) -> str:
    text = re.sub(r"(运维)?手册$", "", str(title or "")).replace("·", " ").strip()
    return text or str(title or "").strip()


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--db",
        default=str(Path.home() / ".ops-agent-dev" / "ops-agent.db"),
        help="SQLite 数据库（只读）",
    )
    parser.add_argument(
        "--out",
        default=str(Path.home() / ".ops-agent-eval" / "wiki_label_worksheet.jsonl"),
        help="输出 JSONL（默认在仓库外）",
    )
    parser.add_argument("--pages", type=int, default=20)
    parser.add_argument("--per-page", type=int, default=2)
    parser.add_argument("--workspace", default=None)
    args = parser.parse_args()

    db = Path(args.db).expanduser()
    if not db.exists():
        print(f"数据库不存在：{db}")
        return 1
    conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    sql = (
        "SELECT id, workspace_id, title, content_md FROM wiki_pages "
        "WHERE content_md != ''"
    )
    params: list[object] = []
    if args.workspace:
        sql += " AND workspace_id = ?"
        params.append(args.workspace)
    sql += " ORDER BY updated_at DESC LIMIT ?"
    params.append(max(1, args.pages))
    rows = conn.execute(sql, params).fetchall()
    conn.close()

    cases: list[dict[str, object]] = []
    seen_by_workspace: dict[str, set[str]] = {}
    per_page = max(1, args.per_page)
    for page_id, workspace_id, title, content_md in rows:
        seen = seen_by_workspace.setdefault(str(workspace_id), set())
        queries: list[tuple[str, str]] = []
        cleaned = _clean_title(str(title or ""))
        if cleaned and cleaned not in seen:
            queries.append(("title", cleaned))
        for line in str(content_md or "").splitlines():
            match = HEADING_RE.match(line)
            if not match:
                continue
            heading = match.group(1).strip()
            if 3 <= len(heading) <= 30 and heading not in seen:
                queries.append(("heading", heading))
            if len(queries) >= per_page:
                break
        for kind, query in queries[:per_page]:
            seen.add(query)
            cases.append(
                {
                    "id": f"wiki-{len(cases) + 1:03d}",
                    "workspace_id": str(workspace_id),
                    "page_id": str(page_id),
                    "page_title": str(title or ""),
                    "query": query,
                    "query_kind": kind,
                    "expected_page_id": str(page_id),
                    "label_status": "proposed",
                    "labeler": "",
                    "notes": "",
                }
            )

    out = Path(args.out).expanduser()
    out.parent.mkdir(parents=True, exist_ok=True)
    with out.open("w", encoding="utf-8") as handle:
        for case in cases:
            handle.write(json.dumps(case, ensure_ascii=False) + "\n")
    print(
        f"worksheet={out} pages={len(rows)} cases={len(cases)} "
        "status=proposed（请人工改写 query 并改为 verified）"
    )
    print("提示：文件含真实标题/页面 ID，默认在仓库外；不要提交到公开仓库。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())