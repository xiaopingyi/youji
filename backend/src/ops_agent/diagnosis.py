from typing import Any

from ops_agent.config import Settings
from core.models import Diagnosis


SYSTEM_PROMPT = """你是服务器运维诊断助手。
根据用户描述判断问题严重程度，并给出简短、可执行的下一步操作。

只返回一个 JSON 对象，字段必须是：
- severity: low、medium、high、critical 之一
- summary: 问题摘要
- next_action: 下一步操作

不要返回 Markdown，也不要虚构用户没有提供的监控数据。"""


def diagnose(
    issue: str,
    *,
    client: Any,
    settings: Settings,
) -> Diagnosis:
    """调用 OpenAI 兼容接口，将运维问题转换成结构化诊断结果。"""
    request_options: dict[str, Any] = {
        "model": settings.model,
        "temperature": 0,
        "max_tokens": 512,
        "response_format": {"type": "json_object"},
        "messages": [
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": issue},
        ],
    }
    if settings.reasoning_effort:
        request_options["reasoning_effort"] = settings.reasoning_effort
    response = client.chat.completions.create(**request_options)
    content = response.choices[0].message.content
    return Diagnosis.model_validate_json(content)
