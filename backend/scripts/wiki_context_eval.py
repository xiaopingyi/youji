#!/usr/bin/env python3
"""带会话上下文的 Wiki 检索评测（本地报告，不打印正文）。"""

from __future__ import annotations

import argparse
import json
import re
import shutil
import sqlite3
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from openai import OpenAI  # noqa: E402
from sqlalchemy import create_engine  # noqa: E402

from core.db import init_db, make_session_factory  # noqa: E402
from core.redaction import redact_text  # noqa: E402
from core.secret_store import SecretBox  # noqa: E402
from ops_agent.repo import SqlRepository  # noqa: E402

SECRET_RE = re.compile(
    r"(?i)(password|passwd|pwd|token|secret|api[_-]?key|cookie|session|sess|sig|accts)\s*[:=]"
    r"|sk-[A-Za-z0-9]{8,}|-----BEGIN [^-]+KEY-----|/setcookie|gld:"
)
REWRITE_SYSTEM = (
    "你是运维会话改写器。根据上文，把最后一条用户消息改写成一句"
    "可独立检索的运维问题。必须保留上文明确的主机名、服务名、任务或动作；"
    "不要回答问题，不要解释，不要拒绝，只输出一句问题。"
    "示例：上文“看下 canlian-210 的 nanancl-bak 日志”加“这个服务”"
    "改写为“查看 canlian-210 上 nanancl-back 服务的日志”。"
)
JUDGE_SYSTEM = (
    "你是严格的运维 Wiki 检索评估员。根据用户问题与会话上下文，只看候选页面"
    "是否包含足以回答的信息。不要因为数据可能过期而否定；只输出 JSON。"
)


def _provider(db: Path, provider_id: str | None):
    conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    sql = (
        "SELECT id,name,base_url,api_key_ciphertext,model FROM model_providers "
        "WHERE enabled=1 "
    )
    params: tuple = ()
    if provider_id:
        sql += "AND id=?"
        params = (provider_id,)
    sql += " ORDER BY is_default DESC LIMIT 1"
    row = conn.execute(sql, params).fetchone()
    conn.close()
    return row


def _clean(text: str, limit: int = 500) -> str:
    value = redact_text(str(text or ""))
    if SECRET_RE.search(value):
        value = SECRET_RE.sub("<redacted>", value)
    return re.sub(r"\s+", " ", value).strip()[:limit]


def _parse(text: str) -> dict:
    cleaned = re.sub(r"^```(?:json)?|```$", "", text.strip(), flags=re.M).strip()
    return json.loads(cleaned)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--db", default=str(Path.home() / ".ops-agent-dev" / "ops-agent.db"))
    parser.add_argument("--cases", default=str(Path.home() / ".ops-agent-eval" / "real_questions_candidates.jsonl"))
    parser.add_argument("--triage", default=str(Path.home() / ".ops-agent-eval" / "real_scenarios_triage.jsonl"))
    parser.add_argument("--report", default=str(Path.home() / ".ops-agent-eval" / "real_context_eval.jsonl"))
    parser.add_argument("--provider-id", default=None)
    parser.add_argument("--model", default=None)
    parser.add_argument("--top-k", type=int, default=10)
    args = parser.parse_args()

    db = Path(args.db).expanduser()
    cases = {
        row["id"]: row
        for row in (
            json.loads(line)
            for line in Path(args.cases).expanduser().read_text(encoding="utf-8").splitlines()
            if line.strip()
        )
    }
    triage = {
        row["id"]: row
        for row in (
            json.loads(line)
            for line in Path(args.triage).expanduser().read_text(encoding="utf-8").splitlines()
            if line.strip()
        )
    }
    selected = [
        cases[cid]
        for cid, row in triage.items()
        if row.get("category") == "context_dependent" and cid in cases
    ]
    provider = _provider(db, args.provider_id)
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

    tmp = Path(tempfile.mkdtemp(prefix="ops-wiki-context-"))
    report_rows: list[dict] = []
    stats = {"total": 0, "resolved": 0, "hit1": 0, "hit3": 0, "hit5": 0,
             "hit10": 0, "partial": 0, "no_answer": 0, "error": 0}
    try:
        src = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
        dst = sqlite3.connect(tmp / "eval.db")
        src.backup(dst)
        dst.close()
        src.close()
        source = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
        repo = SqlRepository(
            make_session_factory(create_engine(f"sqlite:///{tmp / 'eval.db'}"))
        )
        init_db(create_engine(f"sqlite:///{tmp / 'eval.db'}"))
        for workspace_id in sorted({str(c["workspace_id"]) for c in selected}):
            repo.backfill_wiki_index(workspace_id)

        for case in selected:
            stats["total"] += 1
            session_id = str(case.get("source_session_id") or "")
            target = re.sub(r"\s+", " ", str(case.get("query") or "")).strip()
            rows = source.execute(
                "SELECT id, role, content FROM messages WHERE session_id=? ORDER BY id",
                (session_id,),
            ).fetchall()
            target_index = next(
                (
                    index
                    for index, (_, role, content) in enumerate(rows)
                    if role == "user"
                    and re.sub(r"\s+", " ", str(content or "")).strip() == target
                ),
                None,
            )
            if target_index is None:
                report_rows.append(
                    {"id": case["id"], "fragment": target, "context": [],
                     "resolved_query": "", "top": [], "verdict": "error",
                     "best_rank": 0, "reason": "找不到原始消息"}
                )
                stats["error"] += 1
                continue
            context_items = []
            for _, role, content in rows[max(0, target_index - 6) : target_index]:
                if role not in {"user", "assistant"}:
                    continue
                context_items.append(f"[{role}] {_clean(content)}")
            context_text = "\n".join(context_items)
            generic_users = {"继续", "好的", "可以", "嗯", "谢谢", "继续吧", "继续部署"}
            last_user = ""
            for item in reversed(context_items):
                if not item.startswith("[user] "):
                    continue
                text = item[len("[user] "):].strip()
                if len(text) >= 10 and text not in generic_users:
                    last_user = text
                    break
            prompt = (
                f"会话上文：\n{context_text or '（无）'}\n\n"
                f"上一条实质用户请求：{last_user or '（无）'}\n"
                f"最后一条用户消息：{target}\n\n"
                "请结合上文补全对象和动作，输出一句独立问题："
            )
            resolved = target
            resolved_source = "fragment"
            try:
                response = client.chat.completions.create(
                    model=model,
                    messages=[
                        {"role": "system", "content": REWRITE_SYSTEM},
                        {"role": "user", "content": prompt},
                    ],
                    temperature=0,
                    max_tokens=120,
                    timeout=60.0,
                )
                candidate = re.sub(
                    r"[\"“”]", "", response.choices[0].message.content or ""
                ).strip()
                if candidate and "无法独立理解" not in candidate:
                    resolved = candidate[:200]
                    resolved_source = "model"
                elif last_user and last_user != target:
                    resolved = f"{last_user} {target}"[:300]
                    resolved_source = "fallback"
            except Exception:
                if last_user and last_user != target:
                    resolved = f"{last_user} {target}"[:300]
                    resolved_source = "fallback"
            if resolved_source != "fragment":
                stats["resolved"] += 1
            items = repo.search_wiki_hybrid(
                str(case["workspace_id"]), resolved, limit=max(1, min(args.top_k, 10))
            )
            blocks = []
            for rank, item in enumerate(items, start=1):
                page = repo.get_wiki_page_by_id(str(item.get("page_id")))
                body = str(page.content_md or "") if page is not None else ""
                blocks.append(
                    f"[{rank}] 标题：{item.get('title')}\n"
                    f"命中片段：{str(item.get('content') or '')[:900]}\n"
                    f"页面摘录：{body[:1200]}"
                )
            judge_prompt = (
                f"会话上文：\n{context_text or '（无）'}\n\n"
                f"用户原消息：{target}\n独立问题：{resolved}\n\n"
                "候选页面：\n" + "\n\n".join(blocks) +
                "\n\n只输出 JSON："
                '{"best_rank": 1-10 或 0, "verdict": "hit|partial|no_answer", '
                '"confidence": 0-1, "reason": "一句话"}。'
            )
            try:
                response = client.chat.completions.create(
                    model=model,
                    messages=[
                        {"role": "system", "content": JUDGE_SYSTEM},
                        {"role": "user", "content": judge_prompt},
                    ],
                    temperature=0,
                    timeout=60.0,
                )
                verdict = _parse(response.choices[0].message.content or "")
            except Exception as exc:
                verdict = {"verdict": "error", "best_rank": 0,
                           "reason": type(exc).__name__}
            best_rank = int(verdict.get("best_rank") or 0)
            kind = str(verdict.get("verdict") or "").lower()
            if kind not in {"hit", "partial", "no_answer", "error"}:
                kind = "hit" if best_rank else "no_answer"
            if best_rank < 0 or best_rank > len(items):
                best_rank = 0
                if kind == "hit":
                    kind = "no_answer"
            if kind == "hit" and best_rank:
                stats["hit1"] += best_rank == 1
                stats["hit3"] += best_rank <= 3
                stats["hit5"] += best_rank <= 5
                stats["hit10"] += best_rank <= 10
            elif kind == "partial":
                stats["partial"] += 1
            elif kind == "error":
                stats["error"] += 1
            else:
                stats["no_answer"] += 1
            report_rows.append(
                {
                    "id": case["id"],
                    "fragment": target,
                    "context": context_items,
                    "resolved_query": resolved,
                    "resolved_source": resolved_source,
                    "top": [
                        {"page_id": item.get("page_id"), "title": item.get("title"),
                         "score": item.get("score"), "retrieval": item.get("retrieval")}
                        for item in items
                    ],
                    "verdict": kind,
                    "best_rank": best_rank,
                    "confidence": verdict.get("confidence"),
                    "reason": verdict.get("reason"),
                }
            )
        source.close()
    finally:
        shutil.rmtree(tmp, ignore_errors=True)

    report = Path(args.report).expanduser()
    report.parent.mkdir(parents=True, exist_ok=True)
    report.write_text(
        "\n".join(json.dumps(row, ensure_ascii=False) for row in report_rows) + "\n",
        encoding="utf-8",
    )
    n = stats["total"] or 1
    print(
        f"total={stats['total']} resolved={stats['resolved']} "
        f"hit@1={stats['hit1']/n:.1%} hit@3={stats['hit3']/n:.1%} "
        f"hit@5={stats['hit5']/n:.1%} hit@10={stats['hit10']/n:.1%} "
        f"partial={stats['partial']} no_answer={stats['no_answer']} "
        f"error={stats['error']}"
    )
    print(f"provider={provider_name} model={model} report={report}")
    print("说明：上下文已脱敏；报告含真实问题/页面，勿提交。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
