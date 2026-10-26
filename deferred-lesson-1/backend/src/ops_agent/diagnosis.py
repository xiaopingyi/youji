from typing import Any

from ops_agent.config import Settings
from ops_agent.models import Diagnosis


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
    # 第一课 TODO：
    # 1. 调用 client.chat.completions.create(...)。
    # 2. 传入 settings.model、SYSTEM_PROMPT 和 issue。
    # 3. 使用 temperature=0、max_tokens=512。
    # 4. 使用 reasoning_effort="none" 关闭当前 Qwen3 服务的思考输出。
    # 5. 使用 response_format={"type": "json_object"} 约束输出。
    # 6. 从 response.choices[0].message.content 取出 JSON 字符串。
    # 7. 使用 Diagnosis.model_validate_json(...) 校验并返回结果。
    raise NotImplementedError("请完成第一课的 diagnose()")
