from types import SimpleNamespace
from unittest.mock import MagicMock

from fakes import FakeRepo

from ops_agent.config import Settings
from core.evaluation import evaluate_agents


def make_settings() -> Settings:
    return Settings(base_url="https://llm.example/v1", api_key="k", model="m")


def make_agent(repo: FakeRepo, name: str):
    agent = repo.create_agent(name=name, description=None, draft_config={})
    repo.publish_agent(
        agent.id,
        {
            "system_prompt": f"你是{name}。",
            "prompt": None,
            "skills": [],
            "tools": [],
            "model": "",
            "knowledge_scope": "public",
            "max_iterations": 8,
        },
    )
    return agent


def text_response(text: str) -> SimpleNamespace:
    return SimpleNamespace(
        choices=[SimpleNamespace(message=SimpleNamespace(content=text, tool_calls=None))]
    )


def make_client(*texts: str) -> MagicMock:
    client = MagicMock()
    client.chat.completions.create.side_effect = [text_response(text) for text in texts]
    return client


def test_evaluate_agents_compares_variants(tmp_path) -> None:
    repo = FakeRepo()
    agent_a = make_agent(repo, "版本A")
    agent_b = make_agent(repo, "版本B")
    cases = tmp_path / "cases.jsonl"
    cases.write_text(
        '{"name": "磁盘", "question": "磁盘满了怎么办", "expected_keywords": ["df", "日志"]}\n'
        '{"name": "Nginx", "question": "nginx 怎么检查配置", "expected_keywords": ["nginx -t"]}\n',
        encoding="utf-8",
    )
    client = make_client(
        "先 df -h 再看日志",
        "nginx -t 即可",
        "df -h 和日志都要看",
        "用 nginx -t 检查",
    )

    result = evaluate_agents(
        repo,
        client,
        make_settings(),
        {},
        agent_a_id=agent_a.id,
        agent_b_id=agent_b.id,
        cases_path=cases,
        print_fn=lambda _message: None,
    )

    assert result["summary"]["A"]["hits"] == 1
    assert result["summary"]["A"]["cases"] == 2
    assert result["summary"]["B"]["hits"] == 1
    assert result["summary"]["B"]["cases"] == 2

    results = repo.list_eval_results(result["id"])
    assert len(results) == 4
    assert {item.variant for item in results} == {"A", "B"}
    assert repo.get_eval_run(result["id"]).finished_at is not None


def test_evaluate_agents_requires_published_agents() -> None:
    repo = FakeRepo()
    agent = repo.create_agent(name="未发布", description=None, draft_config={})
    try:
        evaluate_agents(
            repo,
            make_client(),
            make_settings(),
            {},
            agent_a_id=agent.id,
            agent_b_id=agent.id,
            print_fn=lambda _message: None,
        )
    except ValueError as exc:
        assert "尚未发布" in str(exc)
    else:
        raise AssertionError("未发布智能体应拒绝评测")
