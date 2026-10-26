"""上下文契约：领域包贡献系统提示词片段，内核负责排序与拼接。"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Protocol, Sequence


@dataclass(frozen=True)
class PromptSection:
    text: str
    priority: int = 100


class ContextProvider(Protocol):
    def sections(
        self,
        settings: Any,
        *,
        workspace: Any = None,
        session: Any = None,
    ) -> Sequence[PromptSection]: ...


class BaseContextProvider:
    def sections(
        self,
        settings: Any,
        *,
        workspace: Any = None,
        session: Any = None,
    ) -> Sequence[PromptSection]:
        del settings, workspace, session
        return ()
