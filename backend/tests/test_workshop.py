from fakes import FakeRepo

from ops_agent.experts import EXPERT_CATALOG, seed_experts
from ops_agent.tools import build_registry
from core.workshop import publish_agent


def prepare_library(repo: FakeRepo):
    prompt = repo.create_library_item(
        kind="prompt", name="诊断提示词", description=None, content="你是资深运维专家，先收集证据再给结论。"
    )
    repo.publish_library_item(prompt.id)
    skill = repo.create_library_item(
        kind="skill", name="磁盘处置规程", description=None, content="先 df -h，再定位大文件。"
    )
    repo.publish_library_item(skill.id)
    return prompt, skill


def test_publish_agent_composes_and_freezes_resources() -> None:
    repo = FakeRepo()
    prompt, skill = prepare_library(repo)
    agent = repo.create_agent(
        name="磁盘专家",
        description=None,
        draft_config={
            "base_prompt": "回答要简洁。",
            "prompt_item_id": prompt.id,
            "skill_item_ids": [skill.id],
            "tools": ["check_disk_usage", "custom__weather", "bad tool!"],
            "model": "qwen3:4b",
            "knowledge_scope": "public",
            "max_iterations": 4,
        },
    )

    version = publish_agent(repo, agent.id)

    assert version is not None
    config = version.config
    assert config["prompt"]["version"] == 1
    assert config["skills"][0]["version"] == 1
    assert config["tools"] == ["check_disk_usage", "custom__weather"]
    assert config["max_iterations"] == 4
    assert "回答要简洁。" in config["system_prompt"]
    assert "资深运维专家" in config["system_prompt"]
    assert "技能：磁盘处置规程" in config["system_prompt"]


def test_draft_edits_do_not_change_published_agent_version() -> None:
    repo = FakeRepo()
    prompt, skill = prepare_library(repo)
    agent = repo.create_agent(
        name="磁盘专家",
        description=None,
        draft_config={"prompt_item_id": prompt.id, "tools": ["check_disk_usage"]},
    )
    version = publish_agent(repo, agent.id)
    frozen_prompt = version.config["system_prompt"]

    repo.update_library_item(prompt.id, content="新的提示词内容")
    repo.publish_library_item(prompt.id)
    repo.update_agent(agent.id, draft_config={"prompt_item_id": prompt.id, "tools": []})

    assert repo.get_agent_version(version.id).config["system_prompt"] == frozen_prompt


def test_publish_agent_requires_published_prompt() -> None:
    repo = FakeRepo()
    prompt = repo.create_library_item(
        kind="prompt", name="未发布提示词", description=None, content="内容"
    )
    agent = repo.create_agent(
        name="A", description=None, draft_config={"prompt_item_id": prompt.id}
    )

    try:
        publish_agent(repo, agent.id)
    except ValueError as exc:
        assert "还没有已发布版本" in str(exc)
    else:
        raise AssertionError("引用未发布提示词时应当发布失败")


def test_publish_agent_without_resources_uses_base_prompt() -> None:
    repo = FakeRepo()
    agent = repo.create_agent(
        name="默认专家", description=None, draft_config={"base_prompt": "只回答运维问题。"}
    )

    version = publish_agent(repo, agent.id)

    assert version is not None
    assert version.config["system_prompt"] == "只回答运维问题。"
    assert version.config["prompt"] is None
    assert version.config["skills"] == []


def test_expert_catalog_only_uses_available_tools() -> None:
    repo = FakeRepo()
    registry = build_registry(repo=repo, embedder=object())

    for expert in EXPERT_CATALOG:
        assert set(expert["tools"]) <= set(registry), expert["key"]


def test_seed_experts_publishes_once_and_marks_settings() -> None:
    repo = FakeRepo()

    created = seed_experts(repo)

    assert created == len(EXPERT_CATALOG)
    assert repo.app_settings is not None and repo.app_settings.experts_seeded is True
    agents = repo.list_agents()
    assert len(agents) == len(EXPERT_CATALOG)
    assert all(agent.published_version_id for agent in agents)
    assert {agent.draft_config["category"] for agent in agents} >= {"巡检", "故障诊断"}

    assert seed_experts(repo) == 0
    assert len(repo.list_agents()) == len(EXPERT_CATALOG)
