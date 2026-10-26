"""A/B 评测：同一故障集对比两个已发布智能体（正确性/耗时/token）。"""

from __future__ import annotations

import dataclasses
import json
import time
from pathlib import Path
from typing import Any, Callable

DEFAULT_EVAL_CASES = Path(__file__).parent / "evaluation_data" / "cases.jsonl"


def load_cases(path: str | Path | None = None) -> list[dict[str, Any]]:
    cases_path = Path(path) if path else DEFAULT_EVAL_CASES
    return [
        json.loads(line)
        for line in cases_path.read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]


def _resolve_agent(repo: Any, agent_id: str) -> tuple[Any, Any]:
    agent = repo.get_agent(agent_id)
    if agent is None:
        raise ValueError(f"智能体 {agent_id} 不存在")
    if not agent.published_version_id:
        raise ValueError(f"智能体《{agent.name}》尚未发布")
    version = repo.get_agent_version(agent.published_version_id)
    if version is None:
        raise ValueError(f"智能体《{agent.name}》的发布版本不存在")
    return agent, version


def evaluate_agents(
    repo: Any,
    client: Any,
    settings: Any,
    tools: dict[str, Any],
    *,
    agent_a_id: str,
    agent_b_id: str,
    cases_path: str | Path | None = None,
    print_fn: Callable[[str], None] = print,
) -> dict[str, Any]:
    from core.loop import run_agent

    cases = load_cases(cases_path)
    agent_a, version_a = _resolve_agent(repo, agent_a_id)
    agent_b, version_b = _resolve_agent(repo, agent_b_id)
    eval_run = repo.create_eval_run(
        name=f"A/B 评测：{agent_a.name} vs {agent_b.name}",
        variant_a=f"{agent_a.name} v{version_a.version}",
        variant_b=f"{agent_b.name} v{version_b.version}",
    )
    stats = {
        "A": {"hits": 0, "latency": [], "tokens": 0},
        "B": {"hits": 0, "latency": [], "tokens": 0},
    }

    for case in cases:
        for label, version in (("A", version_a), ("B", version_b)):
            config = version.config or {}
            effective_settings = settings
            overrides: dict[str, Any] = {}
            if config.get("model"):
                overrides["model"] = str(config["model"])
            if config.get("knowledge_scope"):
                overrides["knowledge_scope"] = str(config["knowledge_scope"])
            if overrides:
                effective_settings = dataclasses.replace(settings, **overrides)
            allowed = [str(name) for name in (config.get("tools") or [])]
            variant_tools = {name: tool for name, tool in tools.items() if name in allowed}

            counter = {"total": 0}

            def on_usage(usage: dict[str, Any], accumulator: dict[str, int] = counter) -> None:
                accumulator["total"] += int(usage.get("total_tokens") or 0)

            started_at = time.perf_counter()
            answer: str | None = None
            error: str | None = None
            try:
                answer = run_agent(
                    case["question"],
                    client=client,
                    settings=effective_settings,
                    tools=variant_tools,
                    on_usage=on_usage,
                    system_prompt=(config.get("system_prompt") or None),
                    max_iterations=int(config.get("max_iterations") or 12),
                )
            except Exception as exc:
                error = str(exc)
            latency_ms = int((time.perf_counter() - started_at) * 1000)
            keywords = [str(keyword) for keyword in case.get("expected_keywords") or []]
            hit = bool(answer) and all(keyword.lower() in answer.lower() for keyword in keywords)

            repo.add_eval_result(
                eval_run_id=eval_run.id,
                case_name=str(case.get("name") or case["question"]),
                variant=label,
                answer=answer,
                hit=hit,
                latency_ms=latency_ms,
                total_tokens=int(counter["total"]),
                error=error,
            )
            stats[label]["hits"] += 1 if hit else 0
            stats[label]["latency"].append(latency_ms)
            stats[label]["tokens"] += int(counter["total"])
            suffix = f"（错误：{error}）" if error else ""
            print_fn(
                f"[{label}] {case.get('name')}：{'命中' if hit else '未命中'}{suffix}"
            )

    summary: dict[str, Any] = {}
    for label, stat in stats.items():
        count = len(cases)
        summary[label] = {
            "hits": stat["hits"],
            "cases": count,
            "hit_rate": round(stat["hits"] / count, 4) if count else 0.0,
            "avg_latency_ms": round(sum(stat["latency"]) / count, 1) if count else 0.0,
            "total_tokens": stat["tokens"],
        }
    repo.finish_eval_run(eval_run.id, summary)
    print_fn(json.dumps(summary, ensure_ascii=False, indent=2))
    return {"id": eval_run.id, "summary": summary}
