#!/usr/bin/env python3
"""真实历史问题 → Wiki 检索 → 模型判定是否能回答（本地报告）。"""

from __future__ import annotations

import argparse
import json
import re
import shutil
import sqlite3
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from openai import OpenAI  # noqa: E402
from sqlalchemy import create_engine  # noqa: E402

from core.db import init_db, make_session_factory  # noqa: E402
from core.secret_store import SecretBox  # noqa: E402
from ops_agent.repo import SqlRepository  # noqa: E402

SYSTEM = (
    "你是严格的运维 Wiki 检索评估员。只根据给出的候选页面判断："
    "页面是否包含足以回答用户问题的信息。不要因为数据可能过期而否定；"
    "只要页面有相关事实、步骤或命令即可。只输出 JSON。"
)


def _provider(db: Path, provider_id: str | None):
    conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    if provider_id:
        row = conn.execute(
            "SELECT id,name,base_url,api_key_ciphertext,model FROM model_providers "
            "WHERE id=? AND enabled=1",
            (provider_id,),
        ).fetchone()
    else:
        row = conn.execute(
            "SELECT id,name,base_url,api_key_ciphertext,model FROM model_providers "
            "WHERE enabled=1 ORDER BY is_default DESC LIMIT 1"
        ).fetchone()
    conn.close()
    return row


def _parse_verdict(text: str) -> dict:
    cleaned = re.sub(r"^```(?:json)?|```$", "", text.strip(), flags=re.M).strip()
    return json.loads(cleaned)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--db",
        default=str(Path.home() / ".ops-agent-dev" / "ops-agent.db"),
    )
    parser.add_argument(
        "--cases",
        default=str(
            Path.home() / ".ops-agent-eval" / "real_questions_candidates.jsonl"
        ),
    )
    parser.add_argument(
        "--report",
        default=str(
            Path.home() / ".ops-agent-eval" / "real_scenarios_report.jsonl"
        ),
    )
    parser.add_argument("--provider-id", default=None)
    parser.add_argument("--model", default=None)
    parser.add_argument("--top-k", type=int, default=10)
    parser.add_argument("--content-chars", type=int, default=1000)
    parser.add_argument(
        "--triage",
        default=str(
            Path.home() / ".ops-agent-eval" / "real_scenarios_triage.jsonl"
        ),
    )
    parser.add_argument(
        "--scopes",
        default="",
        help="逗号分隔的 scope，例如 wiki_static；留空表示全部",
    )
    args = parser.parse_args()

    cases_path = Path(args.cases).expanduser()
    cases = [
        json.loads(line)
        for line in cases_path.read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    scopes = {item.strip() for item in args.scopes.split(",") if item.strip()}
    if scopes:
        triage_path = Path(args.triage).expanduser()
        triage = {
            row["id"]: row.get("category")
            for row in (
                json.loads(line)
                for line in triage_path.read_text(encoding="utf-8").splitlines()
                if line.strip()
            )
        }
        cases = [case for case in cases if triage.get(case.get("id")) in scopes]
        if not cases:
            print(f"没有 scopes={sorted(scopes)} 的用例")
            return 1
    provider = _provider(Path(args.db).expanduser(), args.provider_id)
    if provider is None or not provider[2] or not provider[3]:
        print("没有可用的聊天模型配置")
        return 1
    _, provider_name, base_url, ciphertext, provider_model = provider
    key = SecretBox(Path.home() / ".ops-agent" / "settings.key").decrypt(ciphertext)
    if not key:
        print("模型密钥不可用")
        return 1
    model = args.model or provider_model
    client = OpenAI(base_url=base_url, api_key=key, timeout=60.0)

    tmp = Path(tempfile.mkdtemp(prefix="ops-wiki-real-"))
    report_rows: list[dict] = []
    stats = {"total": 0, "hit1": 0, "hit3": 0, "hit5": 0, "hit10": 0,
             "partial": 0, "no_answer": 0, "error": 0}
    try:
        src = sqlite3.connect(f"file:{Path(args.db).expanduser()}?mode=ro", uri=True)
        dst = sqlite3.connect(tmp / "eval.db")
        src.backup(dst)
        dst.close()
        src.close()
        engine = create_engine(f"sqlite:///{tmp / 'eval.db'}")
        init_db(engine)
        repo = SqlRepository(make_session_factory(engine))
        for workspace_id in sorted({str(c["workspace_id"]) for c in cases}):
            repo.backfill_wiki_index(workspace_id)

        for index, case in enumerate(cases, start=1):
            query = str(case.get("query") or "").strip()
            workspace_id = str(case.get("workspace_id") or "")
            stats["total"] += 1
            items = repo.search_wiki_hybrid(
                workspace_id, query, limit=max(1, min(args.top_k, 10))
            )
            if not items:
                report_rows.append(
                    {
                        "id": case.get("id"),
                        "workspace_id": workspace_id,
                        "question": query,
                        "top": [],
                        "verdict": "no_answer",
                        "best_rank": 0,
                        "confidence": 1.0,
                        "reason": "检索无结果",
                    }
                )
                stats["no_answer"] += 1
                continue
            blocks = []
            for rank, item in enumerate(items, start=1):
                page = repo.get_wiki_page_by_id(str(item.get("page_id")))
                body = (
                    str(page.content_md or "")
                    if page is not None
                    else str(item.get("content") or "")
                )
                blocks.append(
                    f"[{rank}] 标题：{item.get('title')}\n"
                    f"命中片段（检索证据）：{str(item.get('content') or '')[:900]}\n"
                    f"页面摘录（可能截断）：{body[: max(200, args.content_chars)]}"
                )
            prompt = (
                f"用户问题：{query}\n\n候选页面：\n" + "\n\n".join(blocks) +
                "\n\n只输出 JSON："
                '{"best_rank": 1-10 或 0, "verdict": "hit|partial|no_answer", '
                '"confidence": 0-1, "reason": "一句话"}。'
                "best_rank 表示最可能回答问题的候选编号；没有则 0。"
            )
            verdict = None
            error = None
            for attempt in range(2):
                try:
                    response = client.chat.completions.create(
                        model=model,
                        messages=[
                            {"role": "system", "content": SYSTEM},
                            {"role": "user", "content": prompt},
                        ],
                        temperature=0,
                        timeout=60.0,
                    )
                    verdict = _parse_verdict(
                        response.choices[0].message.content or ""
                    )
                    break
                except Exception as exc:
                    error = type(exc).__name__
                    time.sleep(1)
            if verdict is None:
                stats["error"] += 1
                report_rows.append(
                    {
                        "id": case.get("id"),
                        "workspace_id": workspace_id,
                        "question": query,
                        "top": [
                            {
                                "page_id": item.get("page_id"),
                                "title": item.get("title"),
                                "score": item.get("score"),
                                "retrieval": item.get("retrieval"),
                            }
                            for item in items
                        ],
                        "verdict": "error",
                        "best_rank": 0,
                        "confidence": 0,
                        "reason": error,
                    }
                )
                continue
            best_rank = int(verdict.get("best_rank") or 0)
            kind = str(verdict.get("verdict") or "").lower()
            if kind not in {"hit", "partial", "no_answer"}:
                kind = "hit" if best_rank else "no_answer"
            if best_rank < 0 or best_rank > len(items):
                best_rank = 0
                kind = "no_answer"
            if kind == "hit" and best_rank:
                stats["hit1"] += best_rank == 1
                stats["hit3"] += best_rank <= 3
                stats["hit5"] += best_rank <= 5
                stats["hit10"] += best_rank <= 10
            elif kind == "partial":
                stats["partial"] += 1
            else:
                stats["no_answer"] += 1
            report_rows.append(
                {
                    "id": case.get("id"),
                    "workspace_id": workspace_id,
                    "question": query,
                    "top": [
                        {
                            "page_id": item.get("page_id"),
                            "title": item.get("title"),
                            "score": item.get("score"),
                            "retrieval": item.get("retrieval"),
                        }
                        for item in items
                    ],
                    "verdict": kind,
                    "best_rank": best_rank,
                    "confidence": verdict.get("confidence"),
                    "reason": verdict.get("reason"),
                }
            )
    finally:
        shutil.rmtree(tmp, ignore_errors=True)

    report = Path(args.report).expanduser()
    report.parent.mkdir(parents=True, exist_ok=True)
    report.write_text(
        "\n".join(json.dumps(row, ensure_ascii=False) for row in report_rows)
        + "\n",
        encoding="utf-8",
    )
    total = stats["total"] or 1
    print(
        f"total={stats['total']} hit@1={stats['hit1']/total:.1%} "
        f"hit@3={stats['hit3']/total:.1%} hit@5={stats['hit5']/total:.1%} "
        f"hit@10={stats['hit10']/total:.1%} partial={stats['partial']} "
        f"no_answer={stats['no_answer']} error={stats['error']}"
    )
    print(f"provider={provider_name} model={model} report={report}")
    print("说明：命中由真实模型判定，不是人工金标；报告含真实问题/页面，勿提交。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())