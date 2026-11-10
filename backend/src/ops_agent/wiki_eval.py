"""Wiki 检索评测：hit@k、MRR 与零结果率。"""

from __future__ import annotations

import json
from typing import Any


def load_wiki_eval_cases(path: Any) -> list[dict[str, Any]]:
    cases: list[dict[str, Any]] = []
    with open(path, encoding="utf-8") as handle:
        for line in handle:
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            case = json.loads(line)
            if not str(case.get("query") or "").strip():
                raise ValueError(f"评测用例缺少 query：{case.get('id')}")
            cases.append(case)
    return cases


def evaluate_wiki_retrieval(
    repo: Any,
    workspace_id: str,
    cases: list[dict[str, Any]],
    *,
    embedder: Any = None,
    top_k: int = 3,
) -> dict[str, Any]:
    hits = 0
    reciprocal = 0.0
    zero_results = 0
    details: list[dict[str, Any]] = []
    positive = 0
    for case in cases:
        query = str(case.get("query") or "").strip()
        expected_title = case.get("expected_title")
        expected_page_id = case.get("expected_page_id")
        acceptable_ids = {
            str(item) for item in (case.get("acceptable_page_ids") or [])
        }
        acceptable_titles = {
            str(item) for item in (case.get("acceptable_titles") or [])
        }
        if not query:
            continue
        query_vector = None
        if embedder is not None:
            try:
                query_vector = embedder.embed(
                    [query], timeout_seconds=8.0, attempts=1
                )[0]
            except Exception:
                query_vector = None
        items = repo.search_wiki_hybrid(
            workspace_id, query, query_vector=query_vector, limit=top_k
        )
        if not items:
            zero_results += 1
        titles = [str(item.get("title") or "") for item in items]
        page_ids = [str(item.get("page_id") or "") for item in items]
        candidates: list[int] = []
        for index, (page_id, title) in enumerate(
            zip(page_ids, titles), start=1
        ):
            if expected_page_id and page_id == str(expected_page_id):
                candidates.append(index)
            elif expected_title and title == str(expected_title):
                candidates.append(index)
            elif page_id in acceptable_ids or title in acceptable_titles:
                candidates.append(index)
        rank = min(candidates) if candidates else 0
        if expected_title or expected_page_id:
            positive += 1
            if rank:
                hits += 1
                reciprocal += 1.0 / rank
        details.append(
            {
                "case_id": case.get("id"),
                "query": query,
                "expected": expected_page_id or expected_title,
                "titles": titles,
                "page_ids": page_ids,
                "acceptable_page_ids": sorted(acceptable_ids),
                "matched_page_id": page_ids[rank - 1] if rank else None,
                "rank": rank,
                "hit": bool(rank),
                "retrieval": [item.get("retrieval") for item in items],
            }
        )
    return {
        "cases": len(details),
        "positive_cases": positive,
        "hit_rate": round(hits / positive, 4) if positive else 0.0,
        "mrr": round(reciprocal / positive, 4) if positive else 0.0,
        "zero_result_rate": round(zero_results / len(details), 4)
        if details
        else 0.0,
        "details": details,
    }