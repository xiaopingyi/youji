"""专家库：提示词/Skill 与智能体的组合与发布（发布即冻结）。"""

from __future__ import annotations

import re
from typing import Any

DEFAULT_MAX_ITERATIONS = 12
_TOOL_NAME_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")


def compose_system_prompt(
    base_prompt: Any,
    prompt_item: Any,
    prompt_version: Any,
    skill_pairs: list[tuple[Any, Any]],
) -> str:
    parts: list[str] = []
    if base_prompt and str(base_prompt).strip():
        parts.append(str(base_prompt).strip())
    if prompt_item is not None and prompt_version is not None:
        parts.append(prompt_version.content.strip())
    for item, version in skill_pairs:
        parts.append(f"## 技能：{item.name}\n{version.content.strip()}")
    return "\n\n".join(part for part in parts if part).strip()


def publish_agent(repo: Any, agent_id: str) -> Any:
    """按草稿组合资源并冻结为不可变版本；已发布版本不受后续草稿修改影响。"""
    agent = repo.get_agent(agent_id)
    if agent is None:
        return None
    config = dict(agent.draft_config or {})

    prompt_item = None
    prompt_version = None
    prompt_item_id = config.get("prompt_item_id")
    if prompt_item_id:
        prompt_item = repo.get_library_item(str(prompt_item_id))
        if prompt_item is None:
            raise ValueError("引用的提示词不存在")
        prompt_version = repo.latest_library_version(prompt_item.id)
        if prompt_version is None:
            raise ValueError(f"提示词《{prompt_item.name}》还没有已发布版本")

    skill_pairs: list[tuple[Any, Any]] = []
    for skill_id in config.get("skill_item_ids") or []:
        item = repo.get_library_item(str(skill_id))
        if item is None:
            continue
        version = repo.latest_library_version(item.id)
        if version is None:
            raise ValueError(f"Skill《{item.name}》还没有已发布版本")
        skill_pairs.append((item, version))

    system_prompt = compose_system_prompt(
        config.get("base_prompt"), prompt_item, prompt_version, skill_pairs
    )
    tools: list[str] = []
    for raw_name in config.get("tools") or []:
        name = str(raw_name).strip()
        if _TOOL_NAME_RE.match(name) and name not in tools:
            tools.append(name)
    tools = tools[:50]
    frozen = {
        "system_prompt": system_prompt,
        "prompt": (
            {"item_id": prompt_item.id, "name": prompt_item.name, "version": prompt_version.version}
            if prompt_item is not None and prompt_version is not None
            else None
        ),
        "skills": [
            {"item_id": item.id, "name": item.name, "version": version.version}
            for item, version in skill_pairs
        ],
        "tools": tools,
        "model": str(config.get("model") or "").strip(),
        "knowledge_scope": str(config.get("knowledge_scope") or "public"),
        "max_iterations": int(config.get("max_iterations") or DEFAULT_MAX_ITERATIONS),
        "category": str(config.get("category") or "").strip()[:64],
        "tags": [str(tag).strip() for tag in (config.get("tags") or []) if str(tag).strip()][:12],
        "icon": str(config.get("icon") or "").strip()[:32],
        "suggested_prompts": [
            str(prompt).strip()
            for prompt in (config.get("suggested_prompts") or [])
            if str(prompt).strip()
        ][:4],
        "catalog_key": str(config.get("catalog_key") or "").strip()[:64],
        "builtin": bool(config.get("builtin")),
    }
    return repo.publish_agent(agent_id, frozen)
