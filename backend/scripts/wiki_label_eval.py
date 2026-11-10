#!/usr/bin/env python3
"""按人工标注文件评测真实 Wiki（FTS 基线；只读副本，不打印标题/正文）。"""

from __future__ import annotations

import argparse
import json
import shutil
import sqlite3
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from sqlalchemy import create_engine  # noqa: E402

from core.db import init_db, make_session_factory  # noqa: E402
from ops_agent.repo import SqlRepository  # noqa: E402
from ops_agent.wiki_eval import evaluate_wiki_retrieval  # noqa: E402


def _load_cases(path: Path, status: str) -> list[dict]:
    cases = []
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        case = json.loads(line)
        if status != "all" and case.get("label_status") != status:
            continue
        if not case.get("query") or not case.get("expected_page_id"):
            continue
        cases.append(case)
    return cases


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--db",
        default=str(Path.home() / ".ops-agent-dev" / "ops-agent.db"),
        help="源 SQLite（只读复制）",
    )
    parser.add_argument(
        "--cases",
        default=str(Path.home() / ".ops-agent-eval" / "wiki_label_worksheet.jsonl"),
    )
    parser.add_argument("--status", default="verified", help="verified / proposed / all")
    parser.add_argument("--top-k", type=int, default=3)
    parser.add_argument("--show-misses", action="store_true")
    args = parser.parse_args()

    cases_path = Path(args.cases).expanduser()
    if not cases_path.exists():
        print(f"标注文件不存在：{cases_path}")
        return 1
    cases = _load_cases(cases_path, args.status)
    if not cases:
        print(
            f"没有 status={args.status} 的用例；请把确认后的 label_status 改为 verified。"
        )
        return 1

    src_path = Path(args.db).expanduser()
    tmp = Path(tempfile.mkdtemp(prefix="ops-wiki-label-eval-"))
    try:
        src = sqlite3.connect(f"file:{src_path}?mode=ro", uri=True)
        dst = sqlite3.connect(tmp / "eval.db")
        src.backup(dst)
        dst.close()
        src.close()
        engine = create_engine(f"sqlite:///{tmp / 'eval.db'}")
        init_db(engine)
        repo = SqlRepository(make_session_factory(engine))

        by_workspace: dict[str, list[dict]] = {}
        for case in cases:
            by_workspace.setdefault(str(case["workspace_id"]), []).append(case)
        for workspace_id in by_workspace:
            repo.backfill_wiki_index(workspace_id)

        total = hits = zeros = 0
        reciprocal = 0.0
        details = []
        for workspace_id, workspace_cases in by_workspace.items():
            summary = evaluate_wiki_retrieval(
                repo,
                workspace_id,
                workspace_cases,
                top_k=max(1, min(args.top_k, 10)),
            )
            details.extend(summary["details"])
            total += summary["cases"]
            hits += round(summary["hit_rate"] * summary["positive_cases"])
            reciprocal += summary["mrr"] * summary["positive_cases"]
            zeros += round(summary["zero_result_rate"] * summary["cases"])
        print(
            f"cases={total} status={args.status} "
            f"hit@{args.top_k}={hits / total:.1%} "
            f"mrr={reciprocal / total:.3f} zero={zeros / total:.1%}"
        )
        if args.show_misses:
            for detail in details:
                if not detail["hit"]:
                    print(f"MISS id={detail.get('case_id')} rank=-")
                elif detail["rank"] > 1:
                    print(f"RANK{detail['rank']} id={detail.get('case_id')}")
        print("说明：当前是 FTS 基线；向量评测需先补齐 embedding。")
        return 0
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())